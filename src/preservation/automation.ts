import { proactiveSettings, quietNow } from '../life.ts';
import { bindReviewStore, withdrawn } from './reasoning.ts';
import { Vault } from '../vault.ts';
import { join } from 'node:path';
import { existsSync } from 'node:fs';
import { reserve } from './delivery.ts';
import type { DatabaseSync } from 'node:sqlite';
import type { AppContext } from '../chat.ts';
import { mapJob, normalizeJob, validZone } from '../movein/schedules.ts';
import { stepRule, steppedNext } from './cadence.ts';
import { PlannerStore } from '../planner.ts';
import { digest } from './vault.ts';
import { inspectHome, permitted } from './catalog.ts';
export interface PortableJob {
  id: string;
  kind: 'telegram' | 'task';
  account?: string;
  owner?: number;
  text: string;
  due: number;
  source: string;
  suspended?: boolean;
  validUntil?: number;
  everyMinutes?: number;
  calendar?: { expr: string; zone: string };
  action?: 'probe' | 'check' | 'task' | 'telegram';
}
interface Runtime {
  db: DatabaseSync;
  agent: string;
  owner?: number;
  sender?: string;
  defer?: () => boolean;
  claim?: (source: string, due: number) => void;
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
    (job.suspended !== undefined && typeof job.suspended !== 'boolean') ||
    (job.validUntil !== undefined && (!Number.isSafeInteger(job.validUntil) || job.validUntil <= job.due)) ||
    job.due > 8640000000000000 ||
    !['telegram', 'task'].includes(job.kind) ||
    (job.kind === 'telegram' && (!Number.isSafeInteger(job.owner) || !(Number(job.owner) > 0))) ||
    (job.everyMinutes !== undefined &&
      (!Number.isSafeInteger(job.everyMinutes) || job.everyMinutes < (job.action === 'probe' ? 1 : 15) || job.everyMinutes > 525600))
  )
    throw Error('Invalid portable job');
  if (job.calendar && (job.everyMinutes || !calendarNext(job.calendar, job.due - 60000))) throw Error('Unsupported recurrence');
  if (job.action !== undefined && job.action !== job.kind && !(['probe', 'check'].includes(job.action) && job.kind === 'task'))
    throw Error('Unsupported action');
  db.exec(`CREATE TABLE IF NOT EXISTS portable_rules(agent TEXT,id TEXT,rule TEXT,PRIMARY KEY(agent,id));
  CREATE TABLE IF NOT EXISTS portable_jobs(agent TEXT,id TEXT,kind TEXT,owner INTEGER,body TEXT,due INTEGER,source TEXT,period INTEGER,status TEXT,attempts INTEGER,next INTEGER,PRIMARY KEY(agent,id));
 CREATE TABLE IF NOT EXISTS portable_receipts(agent TEXT,id TEXT,due INTEGER,finished INTEGER,status TEXT,PRIMARY KEY(agent,id,due));`);
  db.exec('SAVEPOINT add_portable');
  try {
    if (
      db.prepare("select 1 from sqlite_master where type='table' and name='native_work'").get() &&
      db.prepare('select 1 from native_work where source=?').get(job.source)
    )
      throw Error('Source already scheduled');
    if (/^[a-f0-9]{64}$/.test(job.source) && db.prepare('SELECT 1 FROM portable_jobs WHERE agent=? AND source=?').get(agent, job.source))
      throw Error('Source already scheduled');
    db.prepare('INSERT INTO portable_jobs VALUES(?,?,?,?,?,?,?,?,?,0,?)').run(
      agent,
      job.id,
      job.kind,
      job.owner ?? null,
      job.text,
      job.due,
      job.source,
      (job.everyMinutes ?? 0) * 60000,
      job.suspended ? 'suspended' : 'ready',
      job.due,
    );
    if (job.account || job.validUntil || job.calendar || job.action === 'check' || job.action === 'probe')
      db.prepare('INSERT INTO portable_rules VALUES(?,?,?)').run(
        agent,
        job.id,
        JSON.stringify({
          account: job.account,
          validUntil: job.validUntil,
          calendar: job.calendar,
          check: job.action === 'check',
          probe: job.action === 'probe',
        }),
      );
    db.exec('RELEASE add_portable');
  } catch (e) {
    db.exec('ROLLBACK TO add_portable; RELEASE add_portable');
    throw e;
  }
}
export function receipts(db: DatabaseSync, agent: string) {
  return db.prepare('SELECT id,kind,status,due,attempts,next FROM portable_jobs WHERE agent=? ORDER BY due,id').all(agent);
}
export async function runDue(rt: Runtime, now: number) {
  const { db, agent } = rt;
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='portable_jobs'").get()) return;
  const hasRules = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='portable_rules'").get();
  // A lost acknowledgement may mean delivery succeeded. Do not replay an in-flight send after a crash.
  db.prepare("UPDATE portable_jobs SET status='uncertain' WHERE agent=? AND status='running' AND next<?").run(agent, now - 900000);
  const jobs = db
    .prepare(
      "SELECT * FROM portable_jobs WHERE agent=? AND status='ready' AND next<=? AND (?=0 OR kind!='telegram') ORDER BY next,id LIMIT 10",
    )
    .all(agent, now, rt.defer?.() ? 1 : 0);
  for (const j of jobs) {
    const rule = hasRules ? db.prepare('SELECT rule FROM portable_rules WHERE agent=? AND id=?').get(agent, j.id) : null;
    const policy = rule ? JSON.parse(String(rule.rule)) : {};
    if (j.kind === 'telegram' && rt.sender !== undefined) {
      if (rt.defer?.()) continue;
      if (!policy.account || (rt.sender && rt.sender !== policy.account)) {
        db.prepare("update portable_jobs set status='suspended' where agent=? and id=? and status='ready' and due=?").run(
          agent,
          j.id,
          j.due,
        );
        continue;
      }
    }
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
    if (policy.validUntil !== undefined && !(now < policy.validUntil)) status = 'expired';
    else if (j.kind === 'telegram') {
      if (rt.owner !== j.owner || !Number.isSafeInteger(rt.owner) || Number(rt.owner) <= 0) status = 'blocked';
      else if (!rt.send || rt.sender === '') status = Number(j.attempts) < 4 ? 'ready' : 'offline';
      else
        try {
          rt.claim?.(String(j.source), Number(j.due));
          const finish = reserve(
            db,
            agent,
            String(j.id),
            String(j.source),
            1,
            Number(j.due),
            { channel: 'telegram', account: rt.sender, recipient: String(j.owner) },
            String(j.body),
          );
          await rt.send(Number(j.owner), String(j.body));
          finish('acknowledged');
          status = 'acknowledged';
        } catch {
          status = 'uncertain';
        }
    } else if (j.kind === 'task') {
      try {
        if (policy.probe) {
          if (!db.prepare('SELECT 1 FROM portable_jobs WHERE agent=? AND id=?').get(agent, j.id)) status = 'blocked';
        } else if (policy.check) {
          if (db.prepare('PRAGMA quick_check(1)').get()?.quick_check !== 'ok') status = 'blocked';
        } else new PlannerStore(db).addTask({ title: String(j.body), dueAt: new Date(Number(j.due)).toISOString() });
      } catch {
        status = 'uncertain';
      }
    } else status = 'blocked';
    const period = Number(j.period);
    const calendarDue = policy.calendar ? calendarNext(policy.calendar, now) : undefined;
    const repeat = (period > 0 || !!calendarDue) && (status === 'acknowledged' || status === 'completed');
    const next = repeat
      ? (calendarDue ?? Number(j.due) + (1 + Math.floor((now - Number(j.due)) / period)) * period)
      : now + 60000 * 2 ** Math.min(5, Number(j.attempts));
    db.exec('BEGIN IMMEDIATE');
    try {
      const changed = db
        .prepare("UPDATE portable_jobs SET status=?,due=?,next=?,attempts=? WHERE agent=? AND id=? AND due=? AND status='running'")
        .run(repeat ? 'ready' : status, repeat ? next : j.due, next, repeat ? 0 : Number(j.attempts) + 1, ...args);
      if (changed.changes && status !== 'ready') db.prepare('INSERT INTO portable_receipts VALUES(?,?,?,?,?)').run(...args, now, status);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}
export function pinPortable(
  db: DatabaseSync,
  agent: string,
  pin: { id: string; owner: number; account: string; source: string; due: number },
) {
  if (
    !/^[1-9][0-9]{0,19}$/.test(pin.account) ||
    typeof pin.account !== 'string' ||
    !Number.isSafeInteger(pin.owner) ||
    pin.owner <= 0 ||
    !Number.isSafeInteger(pin.due)
  )
    throw Error('Invalid pairing');
  db.exec('begin immediate');
  try {
    if (
      !db
        .prepare(
          "UPDATE portable_jobs SET status='ready',next=due WHERE agent=? AND id=? AND owner=? AND source=? AND due=? AND status='suspended' AND kind='telegram'",
        )
        .run(agent, pin.id, pin.owner, pin.source, pin.due).changes
    )
      throw Error('Wrong suspended route');
    db.prepare("insert into portable_rules values(?,?,?) on conflict(agent,id) do update set rule=json_set(rule,'$.account',?)").run(
      agent,
      pin.id,
      JSON.stringify({ account: pin.account }),
      pin.account,
    );
    db.exec('commit');
  } catch (e) {
    db.exec('rollback');
    throw e;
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
      defer: () => !proactiveSettings(app).enabled || quietNow(app, now),
      claim: (source, due) => {
        const dir = join(app.dataDir, 'private-records');
        if (!existsSync(join(dir, 'master.key'))) throw Error('Missing route vault');
        const agent = app.companionId!,
          v = new Vault(dir);
        bindReviewStore(app.store.db, agent, v);
        const mark = 'work75-' + digest(agent + '|' + source);
        if (withdrawn(v, agent, [source]) || !(Number(v.get(mark) ?? 0) < due)) throw Error('Route held');
        v.set(mark, String(due));
      },
      sender: tg?.workflowAccount?.() ?? '',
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
export function calendarNext(cal: { expr: string; zone: string }, now: number) {
  if (!validZone(cal.zone) || typeof cal.expr !== 'string') throw Error('Require calendar timezone');
  const rule = stepRule(cal.expr);
  if (rule) return steppedNext(rule, cal.zone, now);
  const job = normalizeJob({ name: 'Reviewed', schedule: { kind: 'cron', expr: cal.expr, tz: cal.zone }, enabled: true });
  const m = job && mapJob(job, new Date(now), cal.zone, 'Reviewed');
  if (!m || m.target !== 'task' || m.repeat === 'none' || !m.dueAt || !(Date.parse(m.dueAt) > now)) throw Error('Unsupported calendar');
  return Date.parse(m.dueAt);
}

export function compileRecipe(
  home: string,
  r: Replacement & { action: 'probe' | 'check' | 'task' | 'telegram'; scriptRef?: string; zone?: string; dependencies: string[] },
  now: number,
) {
  const report = inspectHome(home),
    op = report.operations.find((o) => o.ref === r.source);
  if (
    !op?.active ||
    report.fingerprint !== r.fingerprint ||
    report.duplicates.length ||
    report.invalidCorrections.length ||
    op.scriptRef !== r.scriptRef ||
    (op.scripted && !op.scriptRef) ||
    !['probe', 'check', 'task', 'telegram'].includes(r.action) ||
    JSON.stringify([...(op.dependencies ?? [])].sort()) !== JSON.stringify([...r.dependencies].sort())
  )
    throw Error('Unreviewed dependencies');
  const calendar = op.calendar ? { expr: op.calendar.expr, zone: op.calendar.zone || r.zone || '' } : undefined;
  if (op.interval && op.interval < 15 && r.action !== 'probe') throw Error('Frequent jobs require a local probe');
  const interval = (op.interval ?? 0) * 60000;
  const anchor = op.nextRun ?? now;
  const due = calendar
    ? calendarNext(calendar, now)
    : interval
      ? anchor > now
        ? anchor
        : anchor + (1 + Math.floor((now - anchor) / interval)) * interval
      : Date.parse(op.schedule?.dueAt ?? '');
  if (!Number.isFinite(due) || due <= now) throw Error('Rebuild schedule manually');
  if (r.action === 'telegram' && op.transport === 'legacy') convertLegacy(home, r);
  if (r.action === 'telegram' && op.transport !== 'legacy' && op.transport !== 'telegram') throw Error('No mapping to Telegram');
  const job: PortableJob & { agent: string } = {
    agent: r.agent,
    id: digest(JSON.stringify([r.agent, op.ref])),
    source: op.ref,
    action: r.action,
    kind: r.action === 'telegram' ? 'telegram' : 'task',
    text: r.text,
    due,
    ...(r.action === 'telegram' ? { owner: r.owner } : {}),
    ...(calendar ? { calendar } : {}),
    ...(op.interval ? { everyMinutes: op.interval } : {}),
  };
  return job;
}
export function cancelJob(db: DatabaseSync, agent: string, id: string) {
  if (
    !db
      .prepare("UPDATE portable_jobs SET status='cancelled' WHERE agent=? AND id=? AND status IN ('ready','offline','blocked','suspended')")
      .run(agent, id).changes
  )
    throw Error('No cancellable job');
}

export function reconcileJob(
  db: DatabaseSync,
  agent: string,
  id: string,
  due: number,
  outcome: 'confirmed' | 'not-sent' | 'abandon' | 'suspend' | 'resume',
  now = Date.now(),
) {
  if (!['confirmed', 'not-sent', 'abandon', 'suspend', 'resume'].includes(outcome) || !Number.isSafeInteger(due))
    throw Error('Invalid decision');
  const resume = outcome === 'resume',
    pause = outcome === 'suspend';
  if (resume && due <= now) throw Error('Rebuild missed schedule');
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = db
      .prepare('UPDATE portable_jobs SET status=? WHERE agent=? AND id=? AND due=? AND status=?')
      .run(resume ? 'ready' : pause ? 'suspended' : outcome, agent, id, due, resume ? 'suspended' : pause ? 'ready' : 'uncertain');
    if (!result.changes) throw Error('No matching occurrence');
    if (!pause && !resume)
      db.prepare(
        `INSERT INTO portable_receipts VALUES (?,?,?,?,?)
   ON CONFLICT(agent,id,due) DO UPDATE SET finished=excluded.finished,status=excluded.status WHERE portable_receipts.status='uncertain'`,
      ).run(agent, id, due, now, outcome);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}
