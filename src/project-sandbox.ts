// 4.6.0 Phase 3.2: Per-Project Disposable Container Sandbox Auto-Detection.
// Inspects a workspace for Dockerfile, .devcontainer/devcontainer.json, or docker-compose.yml
// and builds a safe, rootless/read-only container run specification without executing a host shell.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkImage } from './container.ts';
import { ToolError, type Tool } from './tools/types.ts';

export interface ProjectSandboxSpec {
  detected: boolean;
  source: 'devcontainer' | 'dockerfile' | 'compose' | 'default';
  image: string;
  file: string | null;
  readOnlyRoot: boolean;
  networkDisabled: boolean;
}

const DEFAULT_SANDBOX_IMAGE = 'node:22-alpine';

export function detectProjectSandbox(workspaceDir: string): ProjectSandboxSpec {
  const devcontainer = join(workspaceDir, '.devcontainer', 'devcontainer.json');
  if (existsSync(devcontainer)) {
    try {
      const parsed = JSON.parse(readFileSync(devcontainer, 'utf8')) as { image?: unknown };
      const img = typeof parsed.image === 'string' ? parsed.image.trim() : '';
      if (img) {
        checkImage(img);
        return {
          detected: true,
          source: 'devcontainer',
          image: img,
          file: '.devcontainer/devcontainer.json',
          readOnlyRoot: true,
          networkDisabled: true,
        };
      }
    } catch {
      // Fall through to Dockerfile / default.
    }
  }
  const dockerfile = join(workspaceDir, 'Dockerfile');
  if (existsSync(dockerfile)) {
    try {
      const text = readFileSync(dockerfile, 'utf8');
      const m = /^\s*FROM\s+([^\s]+)(?:\s|$)/im.exec(text);
      const img = m ? m[1]!.trim() : '';
      if (img && !img.includes('$')) {
        checkImage(img);
        return {
          detected: true,
          source: 'dockerfile',
          image: img,
          file: 'Dockerfile',
          readOnlyRoot: true,
          networkDisabled: true,
        };
      }
    } catch {
      // Fall through to default.
    }
  }
  const compose = join(workspaceDir, 'docker-compose.yml');
  if (existsSync(compose)) {
    return {
      detected: true,
      source: 'compose',
      image: DEFAULT_SANDBOX_IMAGE,
      file: 'docker-compose.yml',
      readOnlyRoot: true,
      networkDisabled: true,
    };
  }
  return {
    detected: false,
    source: 'default',
    image: DEFAULT_SANDBOX_IMAGE,
    file: null,
    readOnlyRoot: true,
    networkDisabled: true,
  };
}

/** Builds a safe, shell-free argv array for running a command inside a disposable container. */
export function buildDisposableSandboxArgv(
  engine: 'podman' | 'docker',
  workspaceDir: string,
  spec: ProjectSandboxSpec,
  command: string,
): string[] {
  checkImage(spec.image);
  const args = [
    engine,
    'run',
    '--rm',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=256',
    '--memory=1g',
  ];
  if (spec.readOnlyRoot) args.push('--read-only', '--tmpfs', '/tmp:rw,noexec,nosuid,size=128m');
  if (spec.networkDisabled) args.push('--network=none');
  args.push('-v', `${workspaceDir}:/workspace:rw`, '-w', '/workspace', spec.image, '/bin/sh', '-c', command);
  return args;
}

export interface SandboxExecResult {
  ok: boolean;
  engine: 'podman' | 'docker' | null;
  image: string;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
}

/** Detects whether podman or docker is available on this host. */
export function detectContainerEngine(): 'podman' | 'docker' | null {
  for (const eng of ['podman', 'docker'] as const) {
    try {
      execFileSync(eng, ['--version'], { timeout: 2500, windowsHide: true, stdio: 'ignore' });
      return eng;
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Executes a command inside an isolated disposable project container with read-only root & optional no-network. */
export async function runInProjectSandbox(
  workspaceDir: string,
  command: string,
  opts: { engine?: 'podman' | 'docker'; allowNetwork?: boolean; timeoutSec?: number } = {},
): Promise<SandboxExecResult> {
  const cmd = String(command ?? '').trim();
  if (!cmd) throw new ToolError('Sandbox command cannot be empty.');
  const spec = detectProjectSandbox(workspaceDir);
  if (opts.allowNetwork) spec.networkDisabled = false;
  const engine = opts.engine ?? detectContainerEngine();
  if (!engine) {
    return {
      ok: false,
      engine: null,
      image: spec.image,
      exitCode: null,
      stdout: '',
      stderr: 'Neither podman nor docker is installed on this host.',
      durationMs: 0,
      timedOut: false,
    };
  }
  const argv = buildDisposableSandboxArgv(engine, workspaceDir, spec, cmd);
  const timeoutMs = Math.max(5, Math.min(180, Number(opts.timeoutSec) || 60)) * 1000;
  const started = Date.now();
  return await new Promise<SandboxExecResult>((resolve) => {
    let timedOut = false;
    execFile(
      argv[0]!,
      argv.slice(1),
      { cwd: workspaceDir, timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        if (err && (err as { killed?: boolean }).killed) timedOut = true;
        const exitCode = err ? (typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code: number }).code) : 1) : 0;
        resolve({
          ok: exitCode === 0 && !timedOut,
          engine,
          image: spec.image,
          exitCode,
          stdout: String(stdout ?? '').slice(0, 12_000),
          stderr: String(stderr ?? '').slice(0, 6_000),
          durationMs: Date.now() - started,
          timedOut,
        });
      },
    );
  });
}

/** Agent tool to inspect or execute commands inside an isolated per-project Docker/Podman container sandbox. */
export function createSandboxExecTool(): Tool {
  return {
    changes: (args) => ['run'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'sandbox_exec',
      description:
        'Inspect the workspace container sandbox spec (action="inspect") or run a build/test/install command inside a disposable isolated Docker/Podman container with dropped capabilities, read-only root, and optional --network=none (action="run").',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['inspect', 'run'] },
          command: { type: 'string', description: 'Shell command to run inside /workspace (required for action="run").' },
          allowNetwork: { type: 'boolean', description: 'Allow outbound network inside container (default false).' },
          timeoutSec: { type: 'integer', description: 'Timeout in seconds (5..180, default 60).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => (a.action === 'inspect' ? 'inspect container sandbox' : `sandbox_exec: ${String(a.command ?? '').slice(0, 60)}`),
    run: async (args, ctx) => {
      const action = String(args.action ?? 'inspect');
      const spec = detectProjectSandbox(ctx.workspaceDir);
      const eng = detectContainerEngine();
      if (action === 'inspect') {
        return `Container sandbox: engine=${eng ?? 'none'}, image=${spec.image}, source=${spec.source}${spec.file ? ` (${spec.file})` : ''}, readOnlyRoot=${spec.readOnlyRoot}, networkDisabled=${spec.networkDisabled}`;
      }
      if (action === 'run') {
        const res = await runInProjectSandbox(ctx.workspaceDir, String(args.command ?? ''), {
          allowNetwork: args.allowNetwork === true,
          timeoutSec: Number(args.timeoutSec) || 60,
        });
        if (!res.engine) throw new ToolError(res.stderr);
        const parts = [`sandbox_exec (${res.engine} · ${res.image}) ${res.ok ? 'PASSED' : res.timedOut ? 'TIMED OUT' : `FAILED (exit ${res.exitCode})`} in ${res.durationMs}ms.`];
        if (res.stdout.trim()) parts.push(`stdout:\n${res.stdout.trim()}`);
        if (res.stderr.trim()) parts.push(`stderr:\n${res.stderr.trim()}`);
        return parts.join('\n\n');
      }
      throw new ToolError(`Unknown sandbox_exec action: ${action}`);
    },
  };
}
