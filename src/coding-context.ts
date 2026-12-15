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

// Cross-layer links have no import edge. Use literal routes and SQL identifiers
// as search keys, then check exact boundaries before returning filenames only.
function relatedContracts(index: CodeMapStore, paths: readonly string[]): Set<string> {
  const result = new Set<string>();
  try {
    const chunks = index.db.prepare('SELECT c.text FROM chunks c JOIN files f ON c.file_id=f.id WHERE f.path=? ORDER BY c.id LIMIT 12');
    const nearby = index.db.prepare(`SELECT f.path, c.text FROM chunks_fts t
      JOIN chunks c ON c.id=t.rowid JOIN files f ON f.id=c.file_id
      WHERE chunks_fts MATCH ? LIMIT 24`);
    const keys = (s: string) => {
      const found = new Set<string>();
      for (const m of s.matchAll(/["'](\/api\/[a-zA-Z0-9_/-]{2,90})["'?]/g)) found.add(m[1]);
      for (const m of s.matchAll(/\b(?:SELECT\s+[^;'"\n]{1,120}?\s+FROM|DELETE\s+FROM|INSERT\s+INTO|UPDATE|JOIN|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?)\s+([a-z_]\w{2,60})\b/gi)) found.add(m[1].toLowerCase());
      return found;
    };
    const contracts = new Set<string>();
    for (const path of paths.slice(0, 2)) {
      for (const c of chunks.all(path)) for (const key of keys(String(c.text))) contracts.add(key);
    }
    for (const key of [...contracts].slice(0, 4)) {
      for (const row of nearby.all('text:"' + key + '"')) {
        if (keys(String(row.text)).has(key)) result.add(String(row.path));
      }
    }
  } catch { /* Partial indexes and SQLite builds without full-text search still have import edges. */ }
  return result;
}

/** Prefer explicit paths, active working-set files, definitions and nearby tests. Never feed source snippets into instructions. */
export function rankedContext(index: CodeMapStore, request: string, dirty: string[], workingSet?: WorkingSetInput): string {
  const ranking = new Map<string, number>();
  const add = (path: string, weight: number) => ranking.set(path, Math.max(weight, ranking.get(path) ?? 0));
  const query = request.slice(0, 4000).replaceAll('\\', '/');
  for (const [position, path] of (workingSet?.edited ?? []).slice(-8).entries()) {
    const hit = index.findPath(path.replaceAll('\\', '/'));
    if (hit.path) add(hit.path, 120 + position);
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
  const seeds = ordered().slice(0, 4);
  const traversed = new Set(seeds.map(([path]) => path));
  if (workingSet?.edited?.length) {
    for (const path of relatedContracts(index, seeds.map(([p]) => p))) add(path, 71);
  }
  for (const [path] of seeds) {
    const deps = index.deps(path);
    for (const caller of deps.importedBy.slice(0, 50)) add(caller.path, testFile.test(caller.path) ? 85 : 40);
    for (const dep of deps.imports.slice(0, 6)) if (dep.resolved) add(dep.resolved, 30);
  }
  // Cover tests importing a facade, not just tests importing the edited module directly.
  for (const [path] of ordered().filter(([p,w]) => w === 40 && !traversed.has(p)).slice(0, 8)) {
    for (const caller of index.deps(path).importedBy.slice(0, 48)) {
      if (testFile.test(caller.path)) add(caller.path, 82);
    }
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
