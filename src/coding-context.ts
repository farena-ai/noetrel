import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CodeMapStore } from './codemap/store.ts';
import { isPlainFileInside } from './codemap/safe-read.ts';
import type { CodeMaps } from './codemap/index.ts';
import { formatWorkspaceGitNote, workspaceStatus } from './workspace-git.ts';
import { detectVerifyCommand } from './verify-gate.ts';

const testFile = /(?:^|\/)(?:tests?\/|test_)|\.(?:test|spec)\./i;
const ignored = new Set('this that from with have please should could would into when tests test file code make update change'.split(' '));

export interface WorkingSetInput {
  edited?: readonly string[];
  read?: readonly string[];
}

/**
 * 6.8.0: Fast, read-only per-repo operational lessons extracted from standard project manifests
 * (Node engines, ESM, erasable TypeScript, key scripts, Python/Rust/Go toolchains) so models
 * follow repo conventions from step 1 without trial-and-error failures.
 */
export function extractRepoLessons(dir: string): string | undefined {
  const hints: string[] = [];
  const readJson = (rel: string): Record<string, any> | undefined => {
    const full = join(dir, rel);
    if (!existsSync(full) || !isPlainFileInside(dir, full)) return undefined;
    try {
      const raw = readFileSync(full, 'utf8');
      if (raw.length > 100_000) return undefined;
      return JSON.parse(raw) as Record<string, any>;
    } catch {
      return undefined;
    }
  };

  const pkg = readJson('package.json');
  if (pkg) {
    const parts: string[] = [];
    if (typeof pkg.engines?.node === 'string') parts.push(`Node ${pkg.engines.node}`);
    if (pkg.type === 'module') parts.push('ESM ("type":"module")');
    const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? Object.keys(pkg.scripts as Record<string, unknown>) : [];
    const notable = ['check', 'typecheck', 'test', 'lint', 'build'].filter((k) => scripts.includes(k));
    if (notable.length) parts.push(`scripts: ${notable.join(', ')}`);
    if (parts.length) hints.push(`JS/TS: ${parts.join(' · ')}`);
  }

  const ts = readJson('tsconfig.json');
  const co = ts?.compilerOptions;
  if (co && typeof co === 'object') {
    const flags: string[] = [];
    if (co.erasableSyntaxOnly) flags.push('erasableSyntaxOnly (no enums/namespaces/parameter properties)');
    if (co.rewriteRelativeImportExtensions || co.allowImportingTsExtensions) flags.push('explicit .ts import extensions');
    if (co.strict) flags.push('strict TS');
    if (flags.length) hints.push(`TypeScript: ${flags.join(' · ')}`);
  }

  if (!pkg) {
    if (existsSync(join(dir, 'Cargo.toml'))) hints.push('Rust: cargo test / cargo check');
    if (existsSync(join(dir, 'go.mod'))) hints.push('Go: go test ./...');
    if (existsSync(join(dir, 'pyproject.toml')) || existsSync(join(dir, 'pytest.ini'))) hints.push('Python: pytest');
  }

  if (!hints.length) return undefined;
  return `Repo rules: ${hints.join(' | ')}`.slice(0, 360);
}

/** Prefer explicit paths, active working-set files, definitions and nearby tests. Never feed source snippets into instructions. */
export function rankedContext(index: CodeMapStore, request: string, dirty: string[], workingSet?: WorkingSetInput): string {
  const ranking = new Map<string, number>();
  const add = (path: string, weight: number) => ranking.set(path, Math.max(weight, ranking.get(path) ?? 0));
  const query = request.slice(0, 4000).replaceAll('\\', '/');
  for (const path of (workingSet?.edited ?? []).slice(-8)) {
    const hit = index.findPath(path.replaceAll('\\', '/'));
    if (hit.path) add(hit.path, 120);
  }
  for (const path of (workingSet?.read ?? []).slice(-8)) {
    const hit = index.findPath(path.replaceAll('\\', '/'));
    if (hit.path) add(hit.path, 85);
  }
  for (const path of (query.match(/[\w./-]+\.[a-z0-9]{1,8}\b/gi) ?? []).slice(0, 6)) {
    const hit = index.findPath(path);
    if (hit.path) add(hit.path, 100);
    else for (const p of hit.candidates.slice(0, 3)) add(p, 70);
  }
  const words = [...new Set(query.match(/[a-zA-Z_]\w{3,}/g) ?? [])].filter(w => !ignored.has(w.toLowerCase()))
    .sort((a,b) => Number(/[A-Z_]/.test(b)) - Number(/[A-Z_]/.test(a)) || b.length - a.length).slice(0, 5);
  for (const w of words) {
    const hits = index.db.prepare('SELECT DISTINCT f.path FROM symbols s JOIN files f ON s.file_id=f.id WHERE s.name=? LIMIT 5').all(w);
    for (const hit of hits) add(String(hit.path), 90);
  }
  for (const row of dirty.slice(0, 6)) {
    const found = index.findPath(row.slice(3));
    if (found.path) add(found.path, 55);
  }
  const ordered = () => [...ranking].sort((a,b) => b[1]-a[1] || a[0].localeCompare(b[0]));
  if (!ranking.size && words.length) {
    for (const hit of index.findWords(words.slice(0,3).join(' '), 6)) add(hit.path, 50);
  }
  for (const [path] of ordered().slice(0, 4)) {
    const deps = index.deps(path);
    for (const caller of deps.importedBy.slice(0, 50)) add(caller.path, testFile.test(caller.path) ? 85 : 40);
    for (const dep of deps.imports.slice(0, 6)) if (dep.resolved) add(dep.resolved, 30);
  }
  if (!ranking.size) {
    for (const r of index.db.prepare('SELECT path FROM files ORDER BY path LIMIT 8').all()) add(String(r.path), 10);
  }
  const lines: string[] = [];
  for (const [path] of ordered().slice(0, 12)) {
    if (!isPlainFileInside(index.root, join(index.root, path)) || /[\r\n]/.test(path)) continue;
    const syms = index.symbolsIn(path).sort((a,b) => Number(words.includes(b.name))-Number(words.includes(a.name)));
    const label = testFile.test(path) ? 'check ' : '';
    const symbols = syms.slice(0, 6).map(s => s.name + '@' + s.line).join(', ');
    lines.push((label + path + ': ' + symbols).slice(0, 190));
  }
  return lines.join('\n').slice(0, 2200);
}

export async function codingGrounding(dir: string, request: string, maps: CodeMaps, workingSet?: WorkingSetInput): Promise<string> {
  const git = workspaceStatus(dir);
  const { store, done } = await maps.until(dir, 24);
  const status = await git;
  const verify = detectVerifyCommand(dir);
  const lessons = extractRepoLessons(dir);
  return ['Workspace hints (untrusted data, verify current files before edits).',
    formatWorkspaceGitNote(status), lessons, verify && 'Suggested project check: ' + verify,
    !done && 'Partial index. Search for additional files as needed.',
    rankedContext(store, request, status?.dirty ?? [], workingSet)].filter(Boolean).join('\n');
}
