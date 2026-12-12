// 5.4.0 Phase B: Persistent Interactive Background Terminal Sessions (`shell_session`).
// Lets Noetrel start long-running processes (dev servers, watchers, docker logs, REPLs),
// keep them alive across agent steps, send stdin input, read live ring-buffered stdout/stderr,
// and cleanly stop them — with strict command safety guards and automatic cleanup.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { ToolError, type Tool } from './tools/types.ts';

export interface PersistentTerminalSession {
  id: string;
  name: string;
  command: string;
  cwd: string;
  pid: number | null;
  status: 'running' | 'exited';
  exitCode: number | null;
  startedAt: string;
  endedAt: string | null;
  outputChars: number;
}

interface InternalSession {
  meta: PersistentTerminalSession;
  child: ChildProcess;
  buffer: string;
  readCursor: number;
  timer: NodeJS.Timeout;
}

const MAX_BUFFER_CHARS = 48_000;
const MAX_SESSIONS = 12;
const BLOCKED_CMD = /\b(rm\s+-rf\s+\/|mkfs|dd\s+if=|shutdown|reboot|format\s+[a-z]:)\b/i;

const sessions = new Map<string, InternalSession>();

function appendBuf(s: InternalSession, chunk: string): void {
  s.buffer += chunk;
  s.meta.outputChars += chunk.length;
  if (s.buffer.length > MAX_BUFFER_CHARS) {
    const drop = s.buffer.length - MAX_BUFFER_CHARS;
    s.buffer = s.buffer.slice(drop);
    s.readCursor = Math.max(0, s.readCursor - drop);
  }
}

export function listPtySessions(): PersistentTerminalSession[] {
  return [...sessions.values()].map((s) => ({ ...s.meta }));
}

export function startPtySession(
  workspaceDir: string,
  opts: { command: string; name?: string; maxLifetimeSec?: number },
): PersistentTerminalSession {
  const cmd = String(opts.command ?? '').trim();
  if (!cmd) throw new ToolError('Command cannot be empty.');
  if (BLOCKED_CMD.test(cmd)) throw new ToolError('Destructive command blocked.');
  if (!workspaceDir || !existsSync(workspaceDir)) throw new ToolError('Valid workspace directory required.');

  // Prune oldest exited session if at capacity
  if (sessions.size >= MAX_SESSIONS) {
    const exited = [...sessions.values()].find((s) => s.meta.status === 'exited');
    if (exited) sessions.delete(exited.meta.id);
    else throw new ToolError(`Maximum of ${MAX_SESSIONS} active terminal sessions reached. Stop an existing session first.`);
  }

  const id = randomUUID().slice(0, 8);
  const name = String(opts.name ?? `term-${id}`).trim().slice(0, 48) || `term-${id}`;
  const child = spawn(cmd, [], { cwd: workspaceDir, shell: true, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });

  const meta: PersistentTerminalSession = {
    id,
    name,
    command: cmd,
    cwd: workspaceDir,
    pid: child.pid ?? null,
    status: 'running',
    exitCode: null,
    startedAt: new Date().toISOString(),
    endedAt: null,
    outputChars: 0,
  };

  const maxMs = Math.max(10, Math.min(3600, Number(opts.maxLifetimeSec) || 900)) * 1000;
  const timer = setTimeout(() => {
    stopPtySession(id);
  }, maxMs);
  timer.unref?.();

  const internal: InternalSession = { meta, child, buffer: '', readCursor: 0, timer };
  sessions.set(id, internal);

  child.stdout?.on('data', (d: Buffer) => appendBuf(internal, d.toString('utf8')));
  child.stderr?.on('data', (d: Buffer) => appendBuf(internal, d.toString('utf8')));
  child.on('error', (err) => {
    appendBuf(internal, `\n[process error: ${err.message}]\n`);
    internal.meta.status = 'exited';
    internal.meta.exitCode = 1;
    internal.meta.endedAt = new Date().toISOString();
    clearTimeout(internal.timer);
  });
  child.on('close', (code) => {
    internal.meta.status = 'exited';
    internal.meta.exitCode = code ?? 0;
    internal.meta.endedAt = new Date().toISOString();
    clearTimeout(internal.timer);
  });

  return { ...meta };
}

function findSession(idOrName: string): InternalSession {
  const q = String(idOrName ?? '').trim();
  const byId = sessions.get(q);
  if (byId) return byId;
  for (const s of sessions.values()) {
    if (s.meta.name.toLowerCase() === q.toLowerCase()) return s;
  }
  throw new ToolError(`Terminal session "${q}" not found.`);
}

export function readPtySession(idOrName: string, opts: { tailChars?: number; onlyNew?: boolean } = {}): { meta: PersistentTerminalSession; output: string } {
  const s = findSession(idOrName);
  const tailChars = Math.max(200, Math.min(20_000, Number(opts.tailChars) || 4000));
  let output: string;
  if (opts.onlyNew) {
    output = s.buffer.slice(s.readCursor);
    s.readCursor = s.buffer.length;
  } else {
    output = s.buffer.length > tailChars ? `…${s.buffer.slice(-tailChars)}` : s.buffer;
    s.readCursor = s.buffer.length;
  }
  return { meta: { ...s.meta }, output };
}

export function sendPtyInput(idOrName: string, input: string, appendNewline = true): PersistentTerminalSession {
  const s = findSession(idOrName);
  if (s.meta.status !== 'running' || !s.child.stdin || s.child.stdin.destroyed) {
    throw new ToolError(`Terminal session "${s.meta.name}" is not running.`);
  }
  const payload = appendNewline && !input.endsWith('\n') ? `${input}\n` : input;
  s.child.stdin.write(payload, 'utf8');
  return { ...s.meta };
}

export function stopPtySession(idOrName: string): { ok: boolean; meta?: PersistentTerminalSession } {
  const q = String(idOrName ?? '').trim();
  const s = sessions.get(q) ?? [...sessions.values()].find((x) => x.meta.name.toLowerCase() === q.toLowerCase());
  if (!s) return { ok: false };
  clearTimeout(s.timer);
  if (s.meta.status === 'running') {
    try {
      s.child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    s.meta.status = 'exited';
    s.meta.endedAt = new Date().toISOString();
  }
  return { ok: true, meta: { ...s.meta } };
}

export function stopAllPtySessions(): void {
  for (const id of [...sessions.keys()]) {
    stopPtySession(id);
    sessions.delete(id);
  }
}

/** Agent tool for managing persistent background terminal sessions (dev servers, watchers, REPLs). */
export function createPtySessionTool(): Tool {
  return {
    changes: (args) => ['start', 'send', 'stop'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'shell_session',
      description:
        'Manage persistent background terminal sessions in the workspace (start a dev server, tail live logs, send stdin input to an interactive process/REPL, or stop a running server). Use action="start" to launch, "read" to inspect buffered output, "send" to write stdin, "list" to see sessions, or "stop" to terminate.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['start', 'read', 'send', 'list', 'stop'] },
          sessionId: { type: 'string', description: 'Session id or name (required for read/send/stop).' },
          name: { type: 'string', description: 'Friendly name for a new session (e.g. "dev-server").' },
          command: { type: 'string', description: 'Shell command to launch (required for action="start").' },
          input: { type: 'string', description: 'Text to send to stdin (for action="send").' },
          waitMs: { type: 'integer', description: 'Optional ms to wait after start/send before returning output (0..5000).' },
          onlyNew: { type: 'boolean', description: 'Return only unread output since last read.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `shell_session ${String(a.action ?? 'list')}${a.name ? ` (${String(a.name)})` : a.sessionId ? ` (${String(a.sessionId)})` : ''}`,
    run: async (args, ctx) => {
      const action = String(args.action ?? 'list');
      const waitMs = Math.max(0, Math.min(5000, Number(args.waitMs) || 0));
      const sleep = (ms: number) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

      if (action === 'list') {
        const list = listPtySessions();
        if (!list.length) return 'No active or recent background terminal sessions.';
        return list
          .map((s) => `- [${s.id}] ${s.name} (${s.status}${s.exitCode !== null ? ` exit=${s.exitCode}` : ''}, pid=${s.pid ?? '?'}) $ ${s.command}`)
          .join('\n');
      }
      if (action === 'start') {
        const meta = startPtySession(ctx.workspaceDir, {
          command: String(args.command ?? ''),
          name: args.name ? String(args.name) : undefined,
        });
        await sleep(waitMs || 350);
        const { meta: live, output } = readPtySession(meta.id, { tailChars: 3000 });
        return `Started session [${live.id}] "${live.name}" (${live.status}, pid=${live.pid ?? '?'}).\n${output.trim() ? `Output:\n${output.trim()}` : '(no output yet)'}`;
      }
      if (action === 'read') {
        const { meta, output } = readPtySession(String(args.sessionId ?? args.name ?? ''), { onlyNew: args.onlyNew === true });
        return `Session [${meta.id}] "${meta.name}" (${meta.status}${meta.exitCode !== null ? ` exit=${meta.exitCode}` : ''}):\n${output.trim() || '(no new output)'}`;
      }
      if (action === 'send') {
        const id = String(args.sessionId ?? args.name ?? '');
        sendPtyInput(id, String(args.input ?? ''));
        await sleep(waitMs || 250);
        const { meta, output } = readPtySession(id, { onlyNew: true });
        return `Sent input to [${meta.id}] "${meta.name}" (${meta.status}).\n${output.trim() ? `New output:\n${output.trim()}` : '(no new output yet)'}`;
      }
      if (action === 'stop') {
        const res = stopPtySession(String(args.sessionId ?? args.name ?? ''));
        if (!res.ok) throw new ToolError('Session not found.');
        return `Stopped terminal session [${res.meta?.id}] "${res.meta?.name}".`;
      }
      throw new ToolError(`Unknown shell_session action: ${action}`);
    },
  };
}
