// 4.9.0: Interactive Streaming Project Terminal (SSE) + Workspace File Explorer Tree & Preview.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { buildDisposableSandboxArgv, detectProjectSandbox } from './project-sandbox.ts';

export interface StreamEvent {
  stream: 'stdout' | 'stderr' | 'meta' | 'exit';
  text?: string;
  code?: number | null;
  sessionId?: string;
  sandboxed?: boolean;
}

const activeSessions = new Map<string, ChildProcess>();
const BLOCKED = /\b(rm\s+-rf\s+\/|mkfs|dd\s+if=|shutdown|reboot|format\s+[a-z]:)\b/i;

export function startStreamSession(
  workspaceDir: string,
  command: string,
  onEvent: (ev: StreamEvent) => void,
  opts: { timeoutMs?: number; sandboxed?: boolean; engine?: 'podman' | 'docker' } = {},
): { sessionId: string; cancel: () => void } {
  const sessionId = randomUUID();
  const cmd = String(command ?? '').trim();
  if (!cmd || BLOCKED.test(cmd)) {
    onEvent({ stream: 'stderr', text: 'Command blocked or empty.\n', sessionId });
    onEvent({ stream: 'exit', code: 1, sessionId });
    return { sessionId, cancel: () => {} };
  }

  let child: ChildProcess;
  let usedSandbox = false;
  if (opts.sandboxed) {
    const spec = detectProjectSandbox(workspaceDir);
    const argv = buildDisposableSandboxArgv(opts.engine ?? 'docker', workspaceDir, spec, cmd);
    usedSandbox = true;
    child = spawn(argv[0]!, argv.slice(1), { cwd: workspaceDir, windowsHide: true });
  } else {
    const shell = process.platform === 'win32' ? 'powershell.exe' : '/bin/sh';
    const args = process.platform === 'win32' ? ['-NoProfile', '-Command', cmd] : ['-lc', cmd];
    child = spawn(shell, args, { cwd: workspaceDir, windowsHide: true });
  }

  activeSessions.set(sessionId, child);
  onEvent({ stream: 'meta', sessionId, sandboxed: usedSandbox, text: `$ ${cmd}\n` });

  const timer = setTimeout(() => {
    try {
      child.kill('SIGTERM');
    } catch {}
    onEvent({ stream: 'stderr', text: '\n[Timed out]\n', sessionId });
  }, Math.min(opts.timeoutMs ?? 120_000, 300_000));
  timer.unref?.();

  child.stdout?.on('data', (chunk: Buffer) => onEvent({ stream: 'stdout', text: chunk.toString('utf8'), sessionId }));
  child.stderr?.on('data', (chunk: Buffer) => onEvent({ stream: 'stderr', text: chunk.toString('utf8'), sessionId }));
  child.on('error', (err) => {
    clearTimeout(timer);
    activeSessions.delete(sessionId);
    onEvent({ stream: 'stderr', text: `${err.message}\n`, sessionId });
    onEvent({ stream: 'exit', code: 1, sessionId });
  });
  child.on('close', (code) => {
    clearTimeout(timer);
    activeSessions.delete(sessionId);
    onEvent({ stream: 'exit', code: code ?? 0, sessionId });
  });

  return {
    sessionId,
    cancel: () => cancelStreamSession(sessionId),
  };
}

export function cancelStreamSession(sessionId: string): boolean {
  const child = activeSessions.get(sessionId);
  if (!child) return false;
  try {
    child.kill('SIGTERM');
  } catch {}
  activeSessions.delete(sessionId);
  return true;
}

export interface TreeEntry {
  path: string;
  name: string;
  kind: 'dir' | 'file';
  size?: number;
  depth: number;
}

const SKIP = new Set(['.git', 'node_modules', '.venv', '__pycache__', 'dist', 'build', '.next', 'outputs']);

export function listWorkspaceTree(workspaceDir: string, maxEntries = 260): TreeEntry[] {
  if (!existsSync(workspaceDir)) return [];
  const out: TreeEntry[] = [];
  const walk = (dir: string, depth: number) => {
    if (out.length >= maxEntries || depth > 5) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    for (const item of items) {
      if (out.length >= maxEntries) break;
      if (SKIP.has(item.name)) continue;
      const full = join(dir, item.name);
      const rel = relative(workspaceDir, full).replace(/\\/g, '/');
      if (item.isDirectory()) {
        out.push({ path: rel, name: item.name, kind: 'dir', depth });
        walk(full, depth + 1);
      } else {
        let size: number | undefined;
        try {
          size = statSync(full).size;
        } catch {}
        out.push({ path: rel, name: item.name, kind: 'file', ...(size !== undefined ? { size } : {}), depth });
      }
    }
  };
  walk(workspaceDir, 0);
  return out;
}

export function readWorkspacePreview(workspaceDir: string, relPath: string, maxBytes = 64 * 1024): { path: string; content: string; truncated: boolean } | null {
  const clean = String(relPath ?? '').trim().replace(/\\/g, '/');
  if (!clean || clean.startsWith('/') || clean.includes('..') || clean.includes('\0')) return null;
  const full = resolve(workspaceDir, clean);
  const root = resolve(workspaceDir);
  if (!full.startsWith(root)) return null;
  if (!existsSync(full)) return null;
  try {
    const st = statSync(full);
    if (!st.isFile()) return null;
    const raw = readFileSync(full);
    if (raw.subarray(0, 4000).includes(0)) return { path: clean, content: '(binary file)', truncated: false };
    const text = raw.subarray(0, maxBytes).toString('utf8');
    return { path: clean, content: text, truncated: raw.length > maxBytes };
  } catch {
    return null;
  }
}
