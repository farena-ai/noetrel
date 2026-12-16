import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from '../chat.ts';
import { PlannerStore } from '../planner.ts';
import { digest } from './vault.ts';
import { inspectHome, permitted } from './catalog.ts';
export interface PortableJob {
  id: string;
  kind: 'telegram' | 'task';
  owner?: number;
  text: string;
  due: number;
  source: string;
  everyMinutes?: number;
}
interface Runtime {
  db: DatabaseSync;
  agent: string;
  owner?: number;
  send?: (id: number, text: string) => Promise<void>;
}

export function schedule(db: DatabaseSync, agent: string, job: PortableJob) {
  if (
    !job ||
    typeof job !== 'object' ||
    ('agent' in job && job.agent !== agent) ||
    !/^[a-z0-9-]{4,40}$/.test(agent) ||
    typeof job.id !== 'string' ||
    !/^[a-zA-Z0-9_-]{1,80}$/.test(job.id) ||
    typeof job.text !== 'string' ||
    job.text.length > 200 ||
    !permitted(job.text.trim()) ||
    typeof job.source !== 'string' ||
    !job.source.trim() ||
    !Number.isSafeInteger(job.due) ||
    job.due <= 0 ||
    job.due > 8640000000000000 ||
    !['telegram', 'task'].includes(job.kind) ||
    (job.kind === 'telegram' && (!Number.isSafeInteger(job.owner) || !(Number(job.owner) > 0))) ||
    (job.everyMinutes !== undefined && (!Number.isSafeInteger(job.everyMinutes) || job.everyMinutes < 15 || job.everyMinutes > 525600))
  )
    throw Error('Invalid portable job');
  db.exec(`CREATE TABLE IF NOT EXISTS portable_jobs(agent TEXT,id TEXT,kind TEXT,owner INTEGER,body TEXT,due INTEGER,source TEXT,period INTEGER,status TEXT,attempts INTEGER,next INTEGER,PRIMARY KEY(agent,id));
 CREATE TABLE IF NOT EXISTS portable_receipts(agent TEXT,id TEXT,due INTEGER,finished INTEGER,status TEXT,PRIMARY KEY(agent,id,due));`);
  db.prepare("INSERT INTO portable_jobs VALUES(?,?,?,?,?,?,?,?,'ready',0,?)").run(
    agent,
    job.id,
    job.kind,
    job.owner ?? null,
    job.text,
    job.due,
    job.source,
    (job.everyMinutes ?? 0) * 60000,
    job.due,
  );
}
export function receipts(db: DatabaseSync, agent: string) {
  return db.prepare('SELECT id,kind,status,due,attempts,next FROM portable_jobs WHERE agent=? ORDER BY due,id').all(agent);
}
export async function runDue(rt: Runtime, now: number) {
  const { db, agent } = rt;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='portable_jobs'").get()) return;
  // A lost acknowledgement may mean delivery succeeded. Do not replay an in-flight send after a crash.
  db.prepare("UPDATE portable_jobs SET status='uncertain' WHERE agent=? AND status='running' AND next<?").run(agent, now - 900000);
  const jobs = db.prepare("SELECT * FROM portable_jobs WHERE agent=? AND status='ready' AND next<=? ORDER BY next LIMIT 10").all(agent, now);
  for (const j of jobs) {
    const args = [agent, j.id, j.due];
    if (
      !db
        .prepare(
          "UPDATE portable_jobs SET status='running',attempts=attempts+1,next=? WHERE agent=? AND id=? AND due=? AND status='ready' AND next<=?",
        )
        .run(now, ...args, now).changes
    )
      continue;
    let status = 'completed';
    if (j.kind === 'telegram') {
      if (rt.owner !== j.owner || !Number.isSafeInteger(rt.owner) || Number(rt.owner) <= 0) status = 'blocked';
      else if (!rt.send) status = Number(j.attempts) < 4 ? 'ready' : 'offline';
      else
        try {
          await rt.send(Number(j.owner), String(j.body));
          status = 'acknowledged';
        } catch {
          status = 'uncertain';
        }
    } else if (j.kind === 'task') {
      try {
        new PlannerStore(db).addTask({ title: String(j.body), dueAt: new Date(Number(j.due)).toISOString() });
      } catch {
        status = 'uncertain';
      }
    } else status = 'blocked';
    const period = Number(j.period);
    const repeat = period > 0 && (status === 'acknowledged' || status === 'completed');
    const next = repeat
      ? Number(j.due) + (1 + Math.floor((now - Number(j.due)) / period)) * period
      : now + 60000 * 2 ** Math.min(5, Number(j.attempts));
    db.exec('BEGIN IMMEDIATE');
    try {
      if (status !== 'ready') db.prepare('INSERT INTO portable_receipts VALUES(?,?,?,?,?)').run(...args, now, status);
      db.prepare('UPDATE portable_jobs SET status=?,due=?,next=?,attempts=? WHERE agent=? AND id=? AND due=?').run(
        repeat ? 'ready' : status,
        repeat ? next : j.due,
        next,
        repeat ? 0 : Number(j.attempts) + 1,
        ...args,
      );
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
export function portableTick(app: AppContext, now: Date) {
  if (app.demo || app.member || !app.store?.db || !app.companionId) return;
  const cfg = app.settings.get().telegram;
  const tg = app.bridges?.telegram;
  return runDue(
    {
      agent: app.companionId,
      db: app.store.db,
      owner: cfg?.ownerChatId,
      ...(cfg?.enabled && tg?.status().running ? { send: (id: number, text: string) => tg.send(id, text) } : {}),
    },
    now.getTime(),
  );
}

interface Replacement {
  agent: string;
  fingerprint: string;
  source: string;
  route: string;
  origin: string;
  owner: number;
  due: number;
  text: string;
  everyMinutes?: number;
}
export function convertLegacy(home: string, r: Replacement): PortableJob & { agent: string } {
  const report = inspectHome(home);
  const route = report.routes.find((x) => x.ref === r.route);
  const job = report.operations.find((x) => x.ref === r.source);
  if (
    !route ||
    !route.target ||
    !route.origins.includes(r.origin) ||
    String(r.owner) !== route.target ||
    !job ||
    job.transport !== 'legacy' ||
    report.duplicates.length ||
    r.fingerprint !== report.fingerprint
  )
    throw Error('Unverified legacy route');
  // The replacement includes only the reviewed message. No legacy code or address is retained.
  return {
    agent: r.agent,
    id: digest(JSON.stringify([r.agent, r.source, r.route])),
    kind: 'telegram',
    owner: r.owner,
    source: r.source,
    text: r.text,
    due: r.due,
    ...(r.everyMinutes === undefined ? {} : { everyMinutes: r.everyMinutes }),
  };
}
export function cancelJob(db: DatabaseSync, agent: string, id: string) {
  if (
    !db.prepare("UPDATE portable_jobs SET status='cancelled' WHERE agent=? AND id=? AND status IN ('ready','offline','blocked')").run(agent, id)
      .changes
  )
    throw Error('No cancellable job');
}
