// 4.9.0: Automatic Post-Edit Diagnostics Loop.
// Runs fast static/syntax/type checks right inside write_file / edit_file and returns
// concise line/column diagnostics in the same tool result so fix loops finish in half the turns.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { validateVisualArtifact } from './proactive-engine.ts';
import { validateInlineHtmlScripts } from './documents/studio-pdf.ts';

/** 5.2.0: Fast static relative ES module import checker (< 2ms) — catches missing ./foo.js imports before runtime. */
export function checkRelativeImports(workspaceDir: string, absFile: string): string[] {
  const issues: string[] = [];
  let src = '';
  try {
    src = readFileSync(absFile, 'utf8');
  } catch {
    return issues;
  }
  const dir = dirname(absFile);
  const rel = relative(workspaceDir, absFile).replace(/\\/g, '/');
  const seen = new Set<string>();
  const re = /(?:from\s+|import\s*\(\s*)['"](\.\.?\/[^'"?#]+)['"]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(src)) !== null) {
    const spec = m[1]!;
    if (seen.has(spec)) continue;
    seen.add(spec);
    const base = resolve(dir, spec);
    const candidates = [
      base,
      `${base}.ts`,
      `${base}.tsx`,
      `${base}.js`,
      `${base}.mjs`,
      `${base}.cjs`,
      join(base, 'index.ts'),
      join(base, 'index.tsx'),
      join(base, 'index.js'),
      join(base, 'index.mjs'),
    ];
    // Handle TypeScript NodeNext pattern where .js maps to .ts on disk
    if (spec.endsWith('.js')) candidates.push(base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'));
    if (!candidates.some((p) => existsSync(p))) {
      issues.push(`${rel}: broken relative import "${spec}" (target file does not exist)`);
    }
  }
  return issues.slice(0, 8);
}

export interface PostEditDiagResult {
  tool: string;
  ok: boolean;
  lines: string[];
}

function runCheck(cmd: string, args: string[], cwd: string, timeoutMs = 10_000): Promise<{ code: number; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      const out = `${stdout ?? ''}\n${stderr ?? ''}`.trim();
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out });
    });
  });
}

export async function runPostEditDiagnostics(workspaceDir: string, absFile: string): Promise<PostEditDiagResult | null> {
  const ext = extname(absFile).toLowerCase();
  const rel = relative(workspaceDir, absFile).replace(/\\/g, '/');

  if (ext === '.json') {
    try {
      JSON.parse(readFileSync(absFile, 'utf8'));
      return { tool: 'json', ok: true, lines: [] };
    } catch (err) {
      return { tool: 'json', ok: false, lines: [`${rel}: ${(err as Error).message}`] };
    }
  }

  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    const r = await runCheck(process.execPath, ['--check', absFile], workspaceDir, 5000);
    const syntaxLines = r.code === 0 ? [] : r.out.split(/\r?\n/).filter(Boolean).slice(0, 6);
    const importLines = checkRelativeImports(workspaceDir, absFile);
    const lines = [...syntaxLines, ...importLines];
    if (!lines.length) return { tool: 'node --check', ok: true, lines: [] };
    return { tool: 'node --check + imports', ok: false, lines };
  }

  if (ext === '.py') {
    const py = process.platform === 'win32' ? 'python' : 'python3';
    const r = await runCheck(py, ['-m', 'py_compile', absFile], workspaceDir, 6000);
    if (r.code === 0) return { tool: 'py_compile', ok: true, lines: [] };
    return { tool: 'py_compile', ok: false, lines: r.out.split(/\r?\n/).filter(Boolean).slice(0, 6) };
  }

  if (ext === '.ts' || ext === '.tsx') {
    const importLines = checkRelativeImports(workspaceDir, absFile);
    const tscBin = join(workspaceDir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
    if (existsSync(join(workspaceDir, 'tsconfig.json')) && existsSync(tscBin)) {
      const r = await runCheck(tscBin, ['--noEmit', '--pretty', 'false'], workspaceDir, 15_000);
      if (r.code === 0 && !importLines.length) return { tool: 'tsc', ok: true, lines: [] };
      const allErrors = r.out.split(/\r?\n/).filter((l) => /error TS\d+:/i.test(l));
      const relLower = rel.toLowerCase();
      const sameFile = allErrors.filter((l) => l.replace(/\\/g, '/').toLowerCase().includes(relLower)).slice(0, 8);
      // 5.2.0: Also surface cross-file type breakages introduced in callers across other files!
      const crossFile = allErrors.filter((l) => !l.replace(/\\/g, '/').toLowerCase().includes(relLower)).slice(0, 5);
      const lines = [...importLines, ...sameFile, ...crossFile.map((l) => `[cross-file] ${l}`)];
      if (lines.length) return { tool: 'tsc', ok: false, lines };
      return { tool: 'tsc', ok: true, lines: [] };
    }
    if (importLines.length) return { tool: 'imports', ok: false, lines: importLines };
  }

  if (ext === '.html' || ext === '.htm' || ext === '.svg') {
    try {
      const raw = readFileSync(absFile, 'utf8');
      const check = validateVisualArtifact(raw, ext);
      const scriptIssues = ext === '.svg' ? [] : validateInlineHtmlScripts(raw);
      const lines = [...check.issues, ...scriptIssues].map((m) => `${rel}: ${m}`);
      if (!lines.length) return { tool: 'visual-check', ok: true, lines: [] };
      return { tool: 'visual-check', ok: false, lines };
    } catch {
      return null;
    }
  }

  return null;
}

export async function formatPostEditDiagnostics(workspaceDir: string, absFile: string): Promise<string> {
  try {
    const res = await runPostEditDiagnostics(workspaceDir, absFile);
    if (!res || res.ok || !res.lines.length) return '';
    return `\n[Post-edit diagnostics (${res.tool})]:\n${res.lines.join('\n')}`;
  } catch {
    return '';
  }
}
