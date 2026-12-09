// 4.7.0 Sprint 3: Interactive Diff Hunk Summary, Per-File Staging & 1-Click PR Helper.
import { execFileSync } from 'node:child_process';

export interface DiffFileSummary {
  file: string;
  additions: number;
  deletions: number;
  hunks: number;
}

export interface SplitDiffRow {
  leftNum: number | null;
  leftText: string;
  leftKind: 'ctx' | 'del' | 'empty' | 'hunk';
  rightNum: number | null;
  rightText: string;
  rightKind: 'ctx' | 'add' | 'empty' | 'hunk';
}

export interface SplitDiffFile {
  file: string;
  additions: number;
  deletions: number;
  rows: SplitDiffRow[];
}

/** 4.9.0: Parses unified diff into side-by-side rows per file for split diff view & inline line comments. */
export function buildSideBySideDiff(rawDiff: string, maxRowsPerFile = 260): SplitDiffFile[] {
  const files: SplitDiffFile[] = [];
  let cur: SplitDiffFile | null = null;
  let lNum = 0;
  let rNum = 0;
  for (const line of String(rawDiff ?? '').split('\n')) {
    const hdr = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (hdr) {
      cur = { file: hdr[2]!, additions: 0, deletions: 0, rows: [] };
      files.push(cur);
      continue;
    }
    if (!cur || cur.rows.length >= maxRowsPerFile) continue;
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('index ')) continue;
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line);
    if (hunk) {
      lNum = Number(hunk[1]);
      rNum = Number(hunk[2]);
      cur.rows.push({ leftNum: null, leftText: line, leftKind: 'hunk', rightNum: null, rightText: line, rightKind: 'hunk' });
      continue;
    }
    if (line.startsWith('-')) {
      cur.deletions++;
      cur.rows.push({ leftNum: lNum++, leftText: line.slice(1), leftKind: 'del', rightNum: null, rightText: '', rightKind: 'empty' });
    } else if (line.startsWith('+')) {
      cur.additions++;
      const prev = cur.rows.at(-1);
      if (prev && prev.leftKind === 'del' && prev.rightKind === 'empty') {
        prev.rightNum = rNum++;
        prev.rightText = line.slice(1);
        prev.rightKind = 'add';
      } else {
        cur.rows.push({ leftNum: null, leftText: '', leftKind: 'empty', rightNum: rNum++, rightText: line.slice(1), rightKind: 'add' });
      }
    } else if (line.startsWith(' ')) {
      cur.rows.push({ leftNum: lNum++, leftText: line.slice(1), leftKind: 'ctx', rightNum: rNum++, rightText: line.slice(1), rightKind: 'ctx' });
    }
  }
  return files;
}

const SAFE_REL = (p: string) => Boolean(p && !p.startsWith('/') && !p.startsWith('-') && !p.includes('..') && !p.includes('\0'));

/** Parses a unified git diff into per-file addition/deletion/hunk statistics. */
export function parseDiffFiles(rawDiff: string): DiffFileSummary[] {
  const out: DiffFileSummary[] = [];
  let cur: DiffFileSummary | null = null;
  for (const line of String(rawDiff ?? '').split('\n')) {
    const hdr = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (hdr) {
      cur = { file: hdr[2]!, additions: 0, deletions: 0, hunks: 0 };
      out.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith('@@')) cur.hunks++;
    else if (line.startsWith('+') && !line.startsWith('+++')) cur.additions++;
    else if (line.startsWith('-') && !line.startsWith('---')) cur.deletions++;
  }
  return out;
}

/** Stages or unstages a single workspace file safely (no shell). */
export function stageWorkspaceFile(workspaceDir: string, relFile: string, stage = true): boolean {
  const clean = relFile.trim().replace(/\\/g, '/');
  if (!SAFE_REL(clean)) return false;
  try {
    const args = stage ? ['add', '--', clean] : ['reset', 'HEAD', '--', clean];
    execFileSync('git', args, { cwd: workspaceDir, timeout: 4000, windowsHide: true, stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Drafts a clean PR title and markdown summary from the current workspace branch and diff. */
export function draftPullRequestInfo(workspaceDir: string): { branch: string; title: string; body: string } | null {
  try {
    const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: workspaceDir, encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
    const stat = execFileSync('git', ['diff', '--stat'], { cwd: workspaceDir, encoding: 'utf8', timeout: 3000, windowsHide: true }).trim();
    const title = branch.replace(/^noetrel\//, '').replace(/[-_]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
    const body = `## Summary\n\nBranch: \`${branch}\`\n\n\`\`\`\n${stat || '(no unstaged diff)'}\n\`\`\`\n`;
    return { branch, title: title || 'Update workspace', body };
  } catch {
    return null;
  }
}
