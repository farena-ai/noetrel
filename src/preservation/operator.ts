import { readFileSync, writeFileSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { writeFileAtomic } from '../fs-util.ts';
import { validatePersona } from '../persona.ts';
import { inspectHome, type Entry } from './catalog.ts';
import { digest, hashFile } from './vault.ts';
import { protectRecords, openRecords, type PrivateRecord } from './records.ts';
import { checkDials } from './studio.ts';
import { checkAgentRoot } from '../agent-boundary.ts';

export function translate(home: string, plan: { fingerprint: string; restricted: Record<string, string> }) {
  const wanted = new Map(Object.entries(plan.restricted));
  const selected: Entry[] = [];
  const report = inspectHome(home, (e) => {
    if (wanted.has(e.ref)) selected.push(e);
  });
  if (report.fingerprint !== plan.fingerprint || report.duplicates.length || report.invalidCorrections.length || !wanted.size)
    throw Error('Stale or ambiguous source');
  const out: PrivateRecord[] = [];
  for (const e of selected) {
    const context = wanted.get(e.ref);
    if (
      !e.scope ||
      e.hold !== 'scope' ||
      typeof context !== 'string' ||
      !wanted.delete(e.ref) ||
      report.corrections.includes(e.source.split(':')[0] + '#' + e.status.split(' #')[1])
    )
      throw Error('Restricted record unavailable');
    if (['task', 'room'].includes(e.scope) ? !/^[a-zA-Z0-9_.-]{1,120}$/.test(context) : context !== '')
      throw Error('Invalid context mapping');
    out.push({
      id: e.ref,
      text: e.text,
      source: e.source,
      scope: e.scope,
      when: e.when,
      category: e.family,
      ...(e.interpretation ? { interpretation: e.interpretation } : {}),
      ...(e.confidence !== undefined ? { confidence: e.confidence } : {}),
      ...(e.counterevidence ? { counterevidence: true } : {}),
      ...(e.subjectKey ? { subject: e.subjectKey } : {}),
      ...(e.speaker ? { speaker: e.speaker } : {}),
      ...(e.evidence ? { evidence: e.evidence } : {}),
      ...(e.recordKey ? { recordKey: e.recordKey } : {}),
      ...(e.expires ? { expires: e.expires } : {}),
      ...(context ? { context } : {}),
    });
  }
  if (wanted.size) throw Error('Unknown source');
  return out;
}

export function writeProtected(file: string, id: string, key: string, rows: PrivateRecord[]) {
  const data = protectRecords(id, key, rows);
  writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
  if (!isDeepStrictEqual(openRecords(id, key, readFileSync(file)), rows)) throw Error('Recovery check failed');
}

export function baseline(dir: string, op: string, expected?: string) {
  checkAgentRoot(dir);
  const path = join(dir, 'persona.json'),
    base = join(dir, 'baseline.json');
  const current = validatePersona(JSON.parse(readFileSync(path, 'utf8')));
  if (op === 'create')
    writeFileSync(base, JSON.stringify({ privatePreservation: true, sheet: current }) + '\n', { flag: 'wx', mode: 0o600 });
  if (!lstatSync(base).isFile()) throw Error('Invalid baseline');
  const bytes = readFileSync(base);
  const hash = digest(bytes);
  const raw = JSON.parse(bytes.toString('utf8'));
  if (raw.privatePreservation !== true || !raw.sheet?.name) throw Error('Invalid baseline');
  const sheet = validatePersona(raw.sheet);
  if (op === 'restore' || op === 'repair') {
    if (hash !== expected) throw Error('Wrong baseline receipt');
    if (!isDeepStrictEqual(sheet, current)) {
      const previous = join(dir, 'persona-before-' + hashFile(path) + '.json');
      writeFileAtomic(previous, JSON.stringify({ privatePreservation: true, sheet: current }));
    }
    writeFileAtomic(path, JSON.stringify(op === 'repair' ? { ...sheet, traits: current.traits } : sheet, null, 2) + '\n');
    return baseline(dir, 'check');
  }
  if (!['check', 'create'].includes(op)) throw Error('Unknown action');
  const changed = (Object.keys({ ...sheet, ...current }) as (keyof typeof current)[]).filter(
    (k) => !isDeepStrictEqual(sheet[k], current[k]),
  );
  return { hash, changed, identityDrift: changed.filter((k) => k !== 'traits'), dials: checkDials(current) };
}
