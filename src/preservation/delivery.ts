import type { DatabaseSync } from 'node:sqlite';
import { digest } from './vault.ts';
const hash = (v: unknown) => digest(JSON.stringify(v));
export function reserve(
  db: DatabaseSync,
  agent: string,
  id: string,
  source: string,
  version: number,
  due: number,
  route: object,
  body: string,
) {
  db.exec(
    'create table if not exists private_deliveries(agent text,id text,occurrence text,version integer,due integer,destination text,payload text,status text,primary key(agent,occurrence))',
  );
  const occurrence = hash([agent, source, /^[a-f0-9]{64}$/.test(source) ? null : id, due]);
  db.prepare("insert into private_deliveries values(?,?,?,?,?,?,?,'uncertain')").run(
    agent,
    id,
    occurrence,
    version,
    due,
    hash([agent, route]),
    hash([agent, version, route, body, []]),
  );
  return (status: string) => {
    if (
      status === 'acknowledged' &&
      !db
        .prepare("update private_deliveries set status=? where agent=? and occurrence=? and status='uncertain'")
        .run(status, agent, occurrence).changes
    )
      throw Error('Missing reservation');
  };
}
export function deliveries(db: DatabaseSync, agent: string, id: string) {
  if (!db.prepare("select 1 from sqlite_master where type='table' and name='private_deliveries'").get()) return [];
  return db
    .prepare(
      'select occurrence,version,due,destination,payload,status from private_deliveries where agent=? and id=? order by due desc limit 500',
    )
    .all(agent, id);
}
