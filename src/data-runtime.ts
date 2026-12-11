// 5.3.0 Phase A: Sandboxed Python + Node Data & Media Power Runtime (`data_run`).
// Gives Noetrel a single deterministic execution tool for everyday business & creative processing:
// crunching CSVs/Excel workbooks, merging/splitting/watermarking PDFs, batch-resizing images,
// plotting publication-grade charts, and media transcoding — with scrubbed secret env vars,
// strict timeouts, workspace scoping, and automatic output artifact discovery.
import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import type { AppContext } from './chat.ts';
import { recordVerificationCatch } from './self-improve.ts';
import { ToolError, type Tool } from './tools/types.ts';

export interface RuntimeProbe {
  pythonBin: string | null;
  pythonPackages: string[];
  nodeBin: string;
  ffmpegBin: string | null;
}

export interface DataRunResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  artifacts: { path: string; size: number }[];
}

const PROBE_PY_PKGS = ['pandas', 'openpyxl', 'pypdf', 'PIL', 'matplotlib', 'reportlab', 'numpy'];
const ARTIFACT_EXT_RE = /\.(?:pdf|xlsx|xls|csv|png|jpe?g|webp|svg|gif|mp4|mp3|wav|zip|docx|pptx|html|json)$/i;
const SECRET_ENV_RE = /(?:KEY|TOKEN|SECRET|PASS|CREDENTIAL|AUTH|COOKIE|VAULT|OPENAI|ANTHROPIC|XAI|GROK|DISCORD|STRIPE|AWS|AZURE|GH_)/i;

let cachedProbe: RuntimeProbe | null = null;

function findBinary(candidates: string[], checkArg = '--version'): string | null {
  for (const bin of candidates) {
    try {
      execFileSync(bin, [checkArg], { timeout: 2500, windowsHide: true, stdio: 'ignore' });
      return bin;
    } catch {
      /* try next */
    }
  }
  return null;
}

/** Detects installed Python, Node, ffmpeg, and key business/media Python packages (cached per process). */
export function probeDataRuntime(force = false): RuntimeProbe {
  if (cachedProbe && !force) return cachedProbe;
  const pythonBin = findBinary(process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python']);
  const ffmpegBin = findBinary(['ffmpeg'], '-version');
  const pythonPackages: string[] = [];

  if (pythonBin) {
    try {
      const checkCode = `import importlib.util, json; pkgs=${JSON.stringify(PROBE_PY_PKGS)}; print(json.dumps([p for p in pkgs if importlib.util.find_spec(p)]))`;
      const out = execFileSync(pythonBin, ['-c', checkCode], {
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const parsed = JSON.parse(out);
      if (Array.isArray(parsed)) {
        for (const p of parsed) if (typeof p === 'string') pythonPackages.push(p);
      }
    } catch {
      /* best effort */
    }
  }

  cachedProbe = {
    pythonBin,
    pythonPackages,
    nodeBin: process.execPath,
    ffmpegBin,
  };
  return cachedProbe;
}

function scrubbedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (SECRET_ENV_RE.test(k)) continue;
    env[k] = v;
  }
  env.PYTHONIOENCODING = 'utf-8';
  env.PYTHONDONTWRITEBYTECODE = '1';
  return env;
}

function snapshotFiles(dir: string, maxDepth = 3): Map<string, number> {
  const out = new Map<string, number>();
  const walk = (cur: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === '.git' || e.name === 'node_modules' || e.name === '.noetrel-run') continue;
      const full = join(cur, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile() && ARTIFACT_EXT_RE.test(e.name)) {
        try {
          out.set(full, statSync(full).mtimeMs);
        } catch {
          /* ignore */
        }
      }
    }
  };
  walk(dir, 0);
  return out;
}

/** Executes a sandboxed Python or Node script inside `workspaceDir` with scrubbed secrets and artifact tracking. */
export async function runDataScript(
  workspaceDir: string,
  opts: { language: 'python' | 'node'; code: string; timeoutSec?: number },
): Promise<DataRunResult> {
  if (!workspaceDir || !existsSync(workspaceDir)) {
    throw new ToolError('A valid workspace directory is required to run data scripts.');
  }
  const code = String(opts.code ?? '').trim();
  if (!code) throw new ToolError('Script code cannot be empty.');
  if (code.length > 60_000) throw new ToolError('Script exceeds 60 KB limit.');

  const probe = probeDataRuntime();
  let bin: string;
  let ext: string;
  if (opts.language === 'python') {
    if (!probe.pythonBin) {
      throw new ToolError('Python is not installed on this host. Use language="node" instead.');
    }
    bin = probe.pythonBin;
    ext = '.py';
  } else {
    bin = probe.nodeBin;
    ext = '.mjs';
  }

  const runDir = join(workspaceDir, '.noetrel-run');
  mkdirSync(runDir, { recursive: true });
  const scriptPath = join(runDir, `job-${Date.now()}-${Math.random().toString(36).slice(2, 7)}${ext}`);
  writeFileSync(scriptPath, code, 'utf8');

  const before = snapshotFiles(workspaceDir);
  const timeoutMs = Math.max(3, Math.min(120, Number(opts.timeoutSec) || 30)) * 1000;
  const started = Date.now();

  try {
    const res = await new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>((resolve) => {
      let timedOut = false;
      const child = execFile(
        bin,
        [scriptPath],
        {
          cwd: workspaceDir,
          env: scrubbedEnv(),
          timeout: timeoutMs,
          maxBuffer: 2 * 1024 * 1024,
          windowsHide: true,
        },
        (err, stdout, stderr) => {
          if (err && (err as { killed?: boolean }).killed) timedOut = true;
          const exitCode = err ? (typeof (err as { code?: unknown }).code === 'number' ? Number((err as { code: number }).code) : 1) : 0;
          resolve({
            exitCode,
            stdout: String(stdout ?? '').slice(0, 12_000),
            stderr: String(stderr ?? '').slice(0, 6_000),
            timedOut,
          });
        },
      );
      child.stdin?.end();
    });

    const after = snapshotFiles(workspaceDir);
    const artifacts: { path: string; size: number }[] = [];
    for (const [full, mtime] of after.entries()) {
      const prev = before.get(full);
      if (prev === undefined || mtime > prev + 10) {
        try {
          const st = statSync(full);
          artifacts.push({ path: relative(workspaceDir, full).replace(/\\/g, '/'), size: st.size });
        } catch {
          /* ignore */
        }
      }
    }

    return {
      ok: res.exitCode === 0 && !res.timedOut,
      exitCode: res.exitCode,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: Date.now() - started,
      timedOut: res.timedOut,
      artifacts: artifacts.slice(0, 20),
    };
  } finally {
    try {
      rmSync(scriptPath, { force: true });
    } catch {
      /* ignore */
    }
  }
}

/** Agent tool for sandboxed Python / Node data crunching, PDF merging/splitting, spreadsheet analysis, and batch media tasks. */
export function createDataRuntimeTool(getApp: () => AppContext): Tool {
  return {
    defaultPermission: 'auto',
    spec: {
      name: 'data_run',
      description:
        'Run a sandboxed Python or Node.js script inside the workspace (secrets scrubbed from env) for fast data crunching, CSV/Excel analysis, chart plotting, PDF merging/splitting/watermarking, batch image processing, or bulk file transformations. Use action="probe" to see installed Python packages and ffmpeg, or action="run" to execute code and auto-list created artifacts.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['probe', 'run'] },
          language: { type: 'string', enum: ['python', 'node'], description: 'Script runtime (defaults to "node" if python unavailable).' },
          code: { type: 'string', description: 'Inline Python or Node.js (ESM) script to execute in workspaceDir.' },
          timeoutSec: { type: 'integer', description: 'Timeout in seconds (3..120, default 30).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => (a.action === 'probe' ? 'probe data_run runtime' : `data_run (${String(a.language ?? 'node')})`),
    run: async (args, ctx) => {
      const app = getApp();
      const action = String(args.action ?? 'probe');
      const probe = probeDataRuntime();
      if (action === 'probe') {
        return [
          `Node.js: ${probe.nodeBin}`,
          `Python: ${probe.pythonBin ?? 'not installed'}${probe.pythonPackages.length ? ` (packages: ${probe.pythonPackages.join(', ')})` : ''}`,
          `ffmpeg: ${probe.ffmpegBin ?? 'not installed'}`,
        ].join('\n');
      }
      if (action === 'run') {
        const lang = args.language === 'python' || args.language === 'node'
          ? args.language
          : probe.pythonBin
            ? 'python'
            : 'node';
        const res = await runDataScript(ctx.workspaceDir, {
          language: lang,
          code: String(args.code ?? ''),
          timeoutSec: Number(args.timeoutSec) || 30,
        });
        if (!res.ok) {
          const errHead = (res.stderr || res.stdout || 'script failed').split(/\r?\n/).find((l) => l.trim()) || 'script failed';
          recordVerificationCatch(app, { domain: 'coding', tool: 'data_run', issue: `${lang}: ${errHead.slice(0, 160)}` });
        }
        const lines: string[] = [
          `data_run (${lang}) ${res.ok ? 'SUCCEEDED' : res.timedOut ? 'TIMED OUT' : `FAILED (exit ${res.exitCode})`} in ${res.durationMs}ms.`,
        ];
        if (res.stdout.trim()) lines.push(`stdout:\n${res.stdout.trim()}`);
        if (res.stderr.trim()) lines.push(`stderr:\n${res.stderr.trim()}`);
        if (res.artifacts.length) {
          lines.push(`Created/updated artifacts:\n${res.artifacts.map((a) => `- ${a.path} (${a.size} bytes)`).join('\n')}`);
        }
        return lines.join('\n\n');
      }
      throw new ToolError(`Unknown data_run action: ${action}`);
    },
  };
}
