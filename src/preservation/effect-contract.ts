import { controlVault, readField, type Host, type Program } from './programs.ts';
import { withdrawn } from './reasoning.ts';
import { fingerprint as hash, valid } from './ledger78.ts';
export interface Effect {
  kind: 'read' | 'cursor' | 'note' | 'file' | 'model' | 'send' | 'attachment' | 'failure' | 'silence' | 'route' | 'write';
  value: string;
}
export function compareEffects(expected: Effect[], actual: Effect[]) {
  if (
    !expected.length ||
    expected.length > 4096 ||
    !expected.every(
      (e) =>
        ['read', 'cursor', 'note', 'file', 'model', 'send', 'attachment', 'failure', 'silence', 'route', 'write'].includes(e.kind) &&
        valid(e.value),
    ) ||
    hash(expected) !== hash(actual)
  )
    throw Error('Unexpected effect');
  return hash(actual);
}
export function stagePipeline(h: Host, p: Program, due: number, now: number) {
  const field = readField(h, p.input!.name, now),
    v = controlVault(h);
  if (!p.pipeline || field.kind !== 'note' || field.revision !== p.input!.revision || p.agent !== h.agent) throw Error('Changed input');
  const occurrence = hash([p.agent, p.source, null, due]),
    cursor = hash([p.agent, p.source, p.pipeline.cursor]);
  h.db.exec(
    'create table if not exists workflow_notes(occurrence text primary key,cursor text,position integer,source text,payload text,unique(cursor,position));create index if not exists workflow_source on workflow_notes(source)',
  );
  const position = Number(h.db.prepare('select coalesce(max(position),0)+1 n from workflow_notes where cursor=?').get(cursor)?.n);
  const refs = [p.source, field.source, ...(field.provenance?.events ?? []), ...(field.provenance ? [field.provenance.revision] : [])];
  if (withdrawn(v, h.agent, refs)) throw Error('Withdrawn');
  const record = {
    refs,
    source: p.source,
    module: p.pipeline.module,
    agent: h.agent,
    revision: p.version,
    due,
    position,
    input: hash(field),
    expires: Math.min(p.until, field.expires ?? Infinity),
    kind: 'pending',
    note: field.text,
    route: hash([p.agent, p.route]),
    payload: hash([p.agent, p.version, p.route, p.body, []]),
  };
  const aad = hash(['pipeline78', h.agent, cursor, position, occurrence]);
  h.db
    .prepare('insert into workflow_notes values(?,?,?,?,?)')
    .run(occurrence, cursor, position, p.source, v.seal(JSON.stringify(record), aad));
}
export function inspectEffects(h: Host, source: string, now = Date.now()) {
  const v = controlVault(h),
    trace: string[] = [];
  let acknowledged = 0,
    available = 0;
  if (h.db.prepare("select 1 from sqlite_master where name='workflow_notes'").get()) {
    const st = h.db.prepare(
      'select n.*,d.destination,d.payload as delivered,d.status from workflow_notes n join private_deliveries d on d.occurrence=n.occurrence and d.agent=? where n.source=? order by n.rowid',
    );
    for (const row of st.iterate(h.agent, source)) {
      const record = JSON.parse(v.unseal(String(row.payload), hash(['pipeline78', h.agent, row.cursor, row.position, row.occurrence])));
      if (
        record.source !== source ||
        record.agent !== h.agent ||
        record.route !== row.destination ||
        record.payload !== row.delivered ||
        record.position !== row.position
      )
        throw Error('Broken effect receipt');
      trace.push(hash([record, row.status]));
      if (row.status === 'acknowledged') acknowledged++;
      if (!withdrawn(v, h.agent, record.refs) && now < record.expires) available++;
    }
    if (h.db.prepare('select count(*) n from workflow_notes where source=?').get(source)?.n !== trace.length)
      throw Error('Delivery evidence missing');
  }
  return { source, count: trace.length, available, acknowledged, trace: hash(trace) };
}
