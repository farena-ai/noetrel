// Offline evaluator. Only aggregate counts leave the input file.
import { readFileSync, statSync } from 'node:fs';
import { codingEvidence } from '../src/coding-evidence.ts';

export type Evidence = { version: string; model: string; language: string; domain: 'coding' | 'companion' } & (
  | { kind: 'fixture' }
  | { kind: 'acceptance'; accepted: boolean }
  | { kind: 'output'; domain: 'coding'; actions: Parameters<typeof codingEvidence>[0] }
  | { kind: 'output'; domain: 'companion'; reply: string; required: string[]; forbidden: string[] }
);

export function evaluate(rows: Evidence[]) {
  if (!Array.isArray(rows) || rows.length > 10000) throw new Error('Expected up to 10000 observations.');
  const by = new Map<string, { model: string; version: string; language: string; domain: string; fixtures: number;
    passed: number; failed: number; unscored: number; accepted: number; reviewed: number }>();
  for (const row of rows) {
    const { model, version, language, domain } = row;
    if (![model, version, language].every(s => typeof s === 'string' && s.trim() && s.length <= 120) ||
        !['coding', 'companion'].includes(domain)) throw new Error('Invalid evaluation key.');
    const key = JSON.stringify([model, version, language, domain]);
    const r = by.get(key) ?? { model, version, language, domain, fixtures: 0, passed: 0, failed: 0, unscored: 0, accepted: 0, reviewed: 0 };
    by.set(key, r);
    if (row.kind === 'fixture') r.fixtures++;
    else if (row.kind === 'acceptance' && typeof row.accepted === 'boolean') {
      r.reviewed++;
      if (row.accepted) r.accepted++;
    } else if (row.kind === 'output' && row.domain === 'coding' && Array.isArray(row.actions)) {
      const result = codingEvidence(row.actions);
      if (result === 'passed' || result === 'failed') r[result]++;
      else r.unscored++;
    } else if (row.kind === 'output' && row.domain === 'companion' && typeof row.reply === 'string' &&
               [row.required, row.forbidden].every(list => Array.isArray(list) && list.every(s => typeof s === 'string' && s.trim()))) {
      const contains = (s: string) => row.reply.normalize('NFKC').toLowerCase().includes(s.normalize('NFKC').toLowerCase());
      if (!row.required.length) r.unscored++;
      else if (row.required.every(contains) && !row.forbidden.some(contains)) r.passed++;
      else r.failed++;
    } else throw new Error('Invalid observation.');
  }
  return [...by.values()];
}

if (process.argv[1]?.replaceAll('\\', '/').endsWith('/eval-seven.ts')) {
  const path = process.argv[2];
  if (!path || !statSync(path).isFile() || statSync(path).size > 8_000_000) throw new Error('Provide a local JSON array up to 8 MB.');
  console.log(JSON.stringify(evaluate(JSON.parse(readFileSync(path, 'utf8'))), null, 2));
}
