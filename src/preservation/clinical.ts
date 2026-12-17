import { deadlines } from './reasoning.ts';
import { lstatSync, readFileSync, existsSync } from 'node:fs';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { digest, readonlyDB, hashFile } from './vault.ts';
import type { PrivateRecord } from './records.ts';

type Kind = 'medication' | 'measurement' | 'appointment' | 'dose' | 'document';
export interface ClinicalMap {
  path: string;
  hash: string;
  kind: Kind;
  table?: string;
  list?: string;
  columns?: Record<string, string>;
  date?: string;
  expected: number;
  namespace: string;
}
const names = ['id', 'when', 'name', 'dose', 'unit', 'value', 'value2', 'title', 'where', 'notes', 'medication', 'status', 'due'];
function checkedPath(root: string, name: string) {
  const file = resolve(root, name),
    rel = relative(root, file);
  if (!rel || isAbsolute(rel) || rel.split(sep).includes('..') || !lstatSync(root).isDirectory()) throw Error('Bad path');
  let p = root;
  for (const part of rel.split(sep)) {
    p = resolve(p, part);
    if (lstatSync(p).isSymbolicLink()) throw Error('No links');
  }
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) throw Error('Not a private file');
  return file;
}
function exactTime(s: unknown) {
  if (typeof s !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/i.test(s) || !Number.isFinite(Date.parse(s)))
    throw Error('Require dated records with timezone');
  return s;
}
export function clinicalRecords(root: string, maps: ClinicalMap[]) {
  const output: PrivateRecord[] = [],
    seen = new Set<string>();
  for (const m of maps) {
    const f = checkedPath(root, m.path);
    if (!/^[a-z0-9_-]{1,48}$/i.test(m.namespace) || !Number.isSafeInteger(m.expected) || m.expected < 0 || hashFile(f) !== m.hash)
      throw Error('Unexpected source');
    if (m.kind === 'document') {
      if (m.expected !== 1 || lstatSync(f).size > 32 * 1024 * 1024) throw Error('Document requires separate review');
      const data = readFileSync(f);
      if (digest(data) !== m.hash) throw Error('Changed document');
      if (seen.has(m.hash)) throw Error('Duplicate document');
      seen.add(m.hash);
      output.push({ id: m.hash, scope: 'document', text: m.path, attachment: data.toString('base64'), source: m.hash, when: exactTime(m.date) });
      continue;
    }
    if (!['medication', 'measurement', 'dose', 'appointment'].includes(m.kind) || !m.columns) throw Error('Invalid mapping');
    const fields = Object.entries(m.columns);
    if (fields.some(([k, v]) => !names.includes(k) || !v || typeof v !== 'string')) throw Error('Unknown field');
    let rows: Record<string, unknown>[];
    if (m.table) {
      if (!/^[a-zA-Z_][a-zA-Z_0-9]*$/.test(m.table) || existsSync(f + '-wal') || existsSync(f + '-journal'))
        throw Error('Use standalone frozen databases');
      const db = readonlyDB(f);
      try {
        if (!db.prepare("select 1 from pragma_table_list where schema='main' and name=? and type='table'").get(m.table)) throw Error('Missing table');
        rows = db.prepare('select * from "' + m.table + '"').all();
      } finally {
        db.close();
      }
    } else {
      const input = JSON.parse(readFileSync(f, 'utf8'));
      rows = m.list ? input[m.list] : input;
    }
    if (!Array.isArray(rows) || rows.length !== m.expected || hashFile(f) !== m.hash) throw Error('Record count or source changed');
    for (const row of rows) {
      const v = Object.fromEntries(
        fields.map(([key, column]) => {
          if (!Object.hasOwn(row, column) || (row[column] !== null && !['string', 'number'].includes(typeof row[column])))
            throw Error('Field mismatch');
          return [key, row[column]];
        }),
      );
      if (v.id == null || !String(v.id).trim()) throw Error('Missing record ID');
      const id = m.namespace + ':' + m.kind + ':' + v.id;
      if (seen.has(id)) throw Error('Duplicate identity');
      seen.add(id);
      if (m.kind === 'dose') {
        if (v.medication == null || !['taken', 'skipped'].includes(String(v.status))) throw Error('Unresolved dose');
        v.medication = m.namespace + ':medication:' + v.medication;
        exactTime(v.due);
      } else if (!String(m.kind === 'appointment' ? (v.title ?? '') : (v.name ?? '')).trim()) throw Error('Missing label');
      if (m.kind === 'measurement' && (!v.unit || !Number.isFinite(v.value))) throw Error('Missing measurement units or value');
      output.push({
        id,
        source: m.hash,
        when: exactTime(v.when),
        scope: m.kind === 'dose' ? 'medication' : m.kind,
        text: JSON.stringify({ kind: m.kind, ...v }),
      });
    }
  }
  for (const r of output)
    if (r.scope === 'medication') {
      const d = JSON.parse(r.text);
      if (d.kind === 'dose' && !seen.has(d.medication)) throw Error('Unlinked dose');
    }
  return output;
}

export function disclosure(
  rows: PrivateRecord[],
  grant: { recipient: string; expires: string; ids: string[]; allowDocuments?: boolean },
  recipient: string,
) {
  if (!recipient || recipient !== grant.recipient || Date.parse(exactTime(grant.expires)) <= Date.now() || !grant.ids.length)
    throw Error('Recipient not authorized');
  const old = deadlines(rows);
  const selected = rows.filter(
    (r) =>
      grant.ids.includes(r.id) &&
      (old.get(r.id)??0)>Date.now() &&
      (!r.expires || Date.parse(r.expires) > Date.now()) &&
      (['medication', 'measurement', 'appointment'].includes(r.scope) || (r.scope === 'document' && grant.allowDocuments === true)),
  );
  if (selected.length !== grant.ids.length) throw Error('Invalid disclosure selection');
  return selected;
}
