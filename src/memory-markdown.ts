// 5.6.0 Phase D: Transparent Hybrid `MEMORY.md` + Daily Logs (`memory/YYYY-MM-DD.md`) Sync.
// Combines OpenClaw's human-readable, editable Markdown memory files with Noetrel's SQLite
// Living Memory Graph so users can inspect, grep, manually edit, or Git-sync everything she remembers.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppContext } from './chat.ts';
import { MEMORY_KINDS, type MemoryKind } from './memory.ts';
import { ToolError, type Tool } from './tools/types.ts';

export interface MemoryMarkdownPaths {
  rootDir: string;
  memoryFile: string;
  dailyDir: string;
  todayFile: string;
}

export function memoryMarkdownPaths(app: AppContext): MemoryMarkdownPaths {
  const rootDir = join(app.dataDir, 'memory-md');
  const dailyDir = join(rootDir, 'memory');
  const today = app.now().toISOString().slice(0, 10);
  return {
    rootDir,
    memoryFile: join(rootDir, 'MEMORY.md'),
    dailyDir,
    todayFile: join(dailyDir, `${today}.md`),
  };
}

/** Exports active SQLite memories into human-readable `<dataDir>/memory-md/MEMORY.md` (preserving user Custom Notes). */
export function syncMemoryToMarkdown(app: AppContext): { path: string; exportedCount: number } {
  const paths = memoryMarkdownPaths(app);
  mkdirSync(paths.dailyDir, { recursive: true });

  // Preserve any user-edited `## Custom Notes` block at the bottom of MEMORY.md
  let customBlock = '';
  if (existsSync(paths.memoryFile)) {
    const prev = readFileSync(paths.memoryFile, 'utf8');
    const idx = prev.indexOf('## Custom Notes');
    if (idx >= 0) customBlock = prev.slice(idx).trim();
  }

  const all = app.memory ? app.memory.list({ limit: 500 }) : [];
  const byCat = new Map<string, string[]>();
  for (const m of all) {
    const cat = String(m.kind || 'fact').trim();
    const list = byCat.get(cat) ?? [];
    list.push(`- ${String(m.content).replace(/\r?\n/g, ' ').trim()}`);
    byCat.set(cat, list);
  }

  const sections: string[] = [
    '# MEMORY.md — Noetrel Transparent Memory',
    '',
    `> Synced ${app.now().toISOString()} · ${all.length} memories. Edit freely or add bullets under any heading and run sync import.`,
    '',
  ];
  for (const [cat, bullets] of [...byCat.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const heading = cat.replace(/\b\w/g, (c) => c.toUpperCase());
    sections.push(`## ${heading}`, ...bullets, '');
  }
  sections.push(customBlock || '## Custom Notes\n<!-- Add manual durable notes here as "- bullet" lines -->\n');

  writeFileSync(paths.memoryFile, sections.join('\n').trimEnd() + '\n', 'utf8');
  return { path: paths.memoryFile, exportedCount: all.length };
}

/** Imports any new bullet lines manually added by the owner in `MEMORY.md` back into SQLite `app.memory` (deduplicated). */
export function importMarkdownToMemory(app: AppContext): { importedCount: number; skippedDuplicates: number } {
  const paths = memoryMarkdownPaths(app);
  if (!existsSync(paths.memoryFile) || !app.memory) return { importedCount: 0, skippedDuplicates: 0 };

  const existing = new Set(
    app.memory
      .list({ limit: 2000 })
      .map((m) => String(m.content).trim().toLowerCase()),
  );
  const raw = readFileSync(paths.memoryFile, 'utf8');
  let curKind: MemoryKind = 'fact';
  const today = app.now().toISOString().slice(0, 10);
  let importedCount = 0;
  let skippedDuplicates = 0;

  for (const line of raw.split(/\r?\n/)) {
    const h = /^##\s+(.+)$/.exec(line.trim());
    if (h) {
      const cat = h[1]!.trim().toLowerCase().split(/\s+/)[0] || 'fact';
      curKind = (MEMORY_KINDS as readonly string[]).includes(cat) ? (cat as MemoryKind) : 'fact';
      continue;
    }
    const b = /^[-*]\s+(.+)$/.exec(line.trim());
    if (!b) continue;
    const text = b[1]!.trim();
    if (text.length < 4 || text.startsWith('<!--')) continue;
    const key = text.toLowerCase();
    if (existing.has(key)) {
      skippedDuplicates++;
      continue;
    }
    existing.add(key);
    app.memory.add({ kind: curKind, content: text, conversationId: null, sourceMessageId: null, happenedOn: today, evidence: 'MEMORY.md' });
    importedCount++;
  }

  return { importedCount, skippedDuplicates };
}

/** Appends a timestamped entry to today's transparent daily log (`memory/YYYY-MM-DD.md`). */
export function appendDailyMemoryLog(app: AppContext, entry: string): { path: string } {
  const paths = memoryMarkdownPaths(app);
  mkdirSync(paths.dailyDir, { recursive: true });
  const text = String(entry ?? '').replace(/\r?\n/g, ' ').trim();
  if (!text) throw new ToolError('Daily log entry cannot be empty.');
  const time = app.now().toISOString().slice(11, 16);
  const header = existsSync(paths.todayFile) ? '' : `# Daily Log — ${app.now().toISOString().slice(0, 10)}\n\n`;
  const prev = existsSync(paths.todayFile) ? readFileSync(paths.todayFile, 'utf8') : '';
  writeFileSync(paths.todayFile, `${prev}${header}- [${time} UTC] ${text}\n`, 'utf8');
  return { path: paths.todayFile };
}

/** Agent tool for transparent bidirectional `MEMORY.md` & `memory/YYYY-MM-DD.md` management. */
export function createMemoryMarkdownTool(getApp: () => AppContext): Tool {
  return {
    changes: (args) => ['sync_export', 'sync_import', 'append_daily'].includes(String(args.action)),
    defaultPermission: 'auto',
    spec: {
      name: 'memory_markdown',
      description:
        'Manage human-readable transparent Markdown memory files (`MEMORY.md` + `memory/YYYY-MM-DD.md`) synced bidirectionally with Noetrel SQLite memory. Export current memory ("sync_export"), import manual owner edits from MEMORY.md ("sync_import"), read MEMORY.md ("read"), or append a timestamped note to today\'s daily log ("append_daily").',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['sync_export', 'sync_import', 'read', 'append_daily'] },
          entry: { type: 'string', description: 'Note to append to today\'s daily log (for append_daily).' },
        },
        required: ['action'],
        additionalProperties: false,
      },
    },
    summarize: (a) => `memory_markdown ${String(a.action ?? '')}`,
    run: async (args) => {
      const app = getApp();
      const action = String(args.action ?? '');
      if (action === 'sync_export') {
        const res = syncMemoryToMarkdown(app);
        return `Exported ${res.exportedCount} memories to ${res.path}.`;
      }
      if (action === 'sync_import') {
        const res = importMarkdownToMemory(app);
        return `Imported ${res.importedCount} new manual memories from MEMORY.md (${res.skippedDuplicates} existing unchanged).`;
      }
      if (action === 'read') {
        const paths = memoryMarkdownPaths(app);
        if (!existsSync(paths.memoryFile)) syncMemoryToMarkdown(app);
        const content = readFileSync(paths.memoryFile, 'utf8');
        return content.slice(0, 12_000);
      }
      if (action === 'append_daily') {
        const res = appendDailyMemoryLog(app, String(args.entry ?? ''));
        return `Appended daily log entry to ${res.path}.`;
      }
      throw new ToolError(`Unknown memory_markdown action: ${action}`);
    },
  };
}
