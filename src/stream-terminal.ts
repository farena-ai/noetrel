// 4.9.0: Interactive Streaming Project Terminal (SSE) + Workspace File Explorer Tree & Preview.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { inside, isSecretPath, resolveInside } from './tools/workspace.ts';
import { join, relative } from 'node:path';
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
  if (!existsSync(workspaceDir) || lstatSync(workspaceDir).isSymbolicLink()) return [];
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
      if (item.isSymbolicLink() || isSecretPath(rel)) continue;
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
  if (!clean || clean.startsWith('/') || clean.split('/').includes('..') || /[:\0]/.test(clean) || isSecretPath(clean)) return null;
  let fd: number | undefined;
  try {
    if (lstatSync(workspaceDir).isSymbolicLink()) return null;
    const root = realpathSync(workspaceDir);
    const full = realpathSync(resolveInside(root, clean));
    if (!inside(root, full) || isSecretPath(relative(root, full))) return null;
    const before = lstatSync(full);
    if (!before.isFile()) return null;
    fd = openSync(full, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== before.dev || st.ino !== before.ino) return null;
    const limit = Math.min(64 * 1024, Math.max(0, Math.trunc(maxBytes)));
    const buffer = Buffer.alloc(Math.min(limit, st.size));
    const raw = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0));
    if (raw.subarray(0, 4000).includes(0)) return { path: clean, content: '(binary file)', truncated: false };
    return { path: clean, content: raw.toString('utf8'), truncated: st.size > raw.length };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
