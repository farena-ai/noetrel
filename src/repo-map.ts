// 4.7.0 Sprint 2: Token-efficient Symbol / Repo Map for Coding Accuracy.
// Scans workspace source files (skipping build/vendor folders) and extracts exported
// functions, classes, interfaces, types, and Python/Go/Rust definitions into a compact index.
import { readdirSync, readFileSync, lstatSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

export interface RepoSymbolFile {
  file: string;
  symbols: string[];
}

export interface RepoMapResult {
  filesScanned: number;
  entries: RepoSymbolFile[];
  summary: string;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'outputs', 'coverage', '.next', '.turbo', 'target', '__pycache__', '.venv']);
const CODE_EXTS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.py', '.go', '.rs']);
const MAX_FILES = 120;
const MAX_FILE_BYTES = 48_000;

const SYMBOL_PATTERNS: readonly RegExp[] = [
  /^\s*export\s+(?:async\s+)?(?:function|class|interface|type|const|enum)\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
  /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/gm,
  /^\s*class\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
  /^\s*pub\s+(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/gm,
  /^\s*func\s+(?:\([^)]+\)\s+)?([A-Z][A-Za-z0-9_]*)\s*\(/gm,
];

export function extractSymbols(source: string): string[] {
  const seen = new Set<string>();
  for (const re of SYMBOL_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) {
      const name = m[1];
      if (name && !seen.has(name)) seen.add(name);
      if (seen.size >= 24) return [...seen];
    }
  }
  return [...seen];
}

export function buildRepoMap(workspaceDir: string, maxChars = 4000): RepoMapResult {
  const entries: RepoSymbolFile[] = [];
  let filesScanned = 0;

  const walk = (dir: string, depth: number) => {
    if (depth > 4 || filesScanned >= MAX_FILES) return;
    let list: string[];
    try {
      list = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of list) {
      if (filesScanned >= MAX_FILES) break;
      if (name.startsWith('.') || SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (st.isFile() && st.size <= MAX_FILE_BYTES && CODE_EXTS.has(extname(name).toLowerCase())) {
        filesScanned++;
        try {
          const syms = extractSymbols(readFileSync(full, 'utf8'));
          if (syms.length || /(?:test|spec)/i.test(name) || depth <= 1) {
            entries.push({ file: relative(workspaceDir, full).replace(/\\/g, '/'), symbols: syms });
          }
        } catch {
          // Ignore unreadable file.
        }
      }
    }
  };

  walk(workspaceDir, 0);
  const lines = entries.map((e) => `${e.file}: ${e.symbols.join(', ')}`);
  const summary = lines.join('\n').slice(0, maxChars);
  return { filesScanned, entries, summary };
}
