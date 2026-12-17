import { withdrawn } from './reasoning.ts';
import type { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { existsSync, mkdirSync } from 'node:fs';
import { Vault } from '../vault.ts';
import { checkAgentRoot } from '../agent-boundary.ts';
import { bindReviewStore } from './reasoning.ts';
import { digest } from './vault.ts';
import { permitted } from './catalog.ts';
import { calendarNext } from './automation.ts';

type Trigger = 'timer' | 'owner-turn' | 'startup' | 'command' | 'tool';
export interface Program {
  agent: string;
  id: string;
  version: number;
  source: string;
  action: 'monitor' | 'maintain' | 'summarize' | 'reflect' | 'explore' | 'project' | 'notify' | 'task' | 'plugin' | 'relay';
  input?: { name: string; revision: number };
  body: string;
  due: number;
  until: number;
  limit: number;
  trigger?: Trigger;
  minutes?: number;
  calendar?: { expr: string; zone: string };
  route?: { channel: 'discord' | 'telegram'; recipient: string };
  model?: { provider: string; name: string; tokens: number };
  plugin?: { id: string; schedule: string; revision: string };
}
export interface Host {
  db: DatabaseSync;
  dir: string;
  agent: string;
}
export interface Runtime extends Host {
  send?: (route: NonNullable<Program['route']>, text: string) => Promise<void>;
  handle?: (p: Program, signal: AbortSignal) => Promise<string>;
  allow?: (p: Program) => boolean;
}
const name = (v: string) => typeof v === 'string' && /^[a-z][a-z0-9_-]{1,39}$/.test(v);
const stamp = (v: number) => Number.isSafeInteger(v) && v > 0 && v <= 8640000000000000;
const recurring = (p: Program) => (p.trigger ?? 'timer') === 'timer';
export function validateProgram(agent: string, p: Program) {
  if (
    !p ||
    !/^[a-z0-9-]{4,40}$/.test(agent) ||
    agent !== p.agent ||
    !name(p.id) ||
    typeof p.source !== 'string' ||
    !/^[a-f0-9]{64}$/.test(p.source) ||
    !Number.isSafeInteger(p.version) ||
    p.version < 1 ||
    !['monitor', 'maintain', 'summarize', 'reflect', 'explore', 'project', 'notify', 'task', 'plugin', 'relay'].includes(p.action) ||
    !['timer', 'owner-turn', 'startup', 'command', 'tool'].includes(p.trigger ?? 'timer') ||
    !stamp(p.due) ||
    !stamp(p.until) ||
    p.until <= p.due ||
    !Number.isSafeInteger(p.limit) ||
    p.limit < 1 ||
    p.limit > 480 ||
    typeof p.body !== 'string' ||
    !p.body.trim() ||
    p.body.length > 480 ||
    !permitted(p.body)
  )
    throw Error('Invalid workload');
  if (
    p.input &&
    (!['summarize', 'reflect', 'explore'].includes(p.action) ||
      !name(p.input.name) ||
      !Number.isSafeInteger(p.input.revision) ||
      p.input.revision < 1)
  )
    throw Error('Invalid input');
  if (p.minutes !== undefined && (!Number.isSafeInteger(p.minutes) || p.minutes < 3 || p.minutes > 525600)) throw Error('Invalid period');
  if (p.calendar && (calendarNext(p.calendar, p.due - 60000) !== p.due || p.minutes)) throw Error('Invalid schedule');
  if (
    !recurring(p) &&
    (p.calendar || p.minutes || !['monitor', 'maintain', 'summarize', 'explore', 'reflect', 'project'].includes(p.action))
  )
    throw Error('Unsafe trigger');
  if (p.calendar && calendarNext(p.calendar, p.due) - p.due < 180000) throw Error('Unsafe calendar');
  if (
    (p.action === 'notify') !== !!p.route ||
    (p.route &&
      (!['telegram', 'discord'].includes(p.route.channel) ||
        typeof p.route.recipient !== 'string' ||
        !/^[1-9][0-9]{0,21}$/.test(p.route.recipient) ||
        p.limit > 24))
  )
    throw Error('Unverified route');
  if (
    ['reflect', 'explore'].includes(p.action) !== !!p.model ||
    (p.model &&
      (!p.model.provider ||
        !p.model.name ||
        !Number.isSafeInteger(p.model.tokens) ||
        p.model.tokens < 16 ||
        p.model.tokens > 512 ||
        p.limit > 8))
  )
    throw Error('Missing bounded model');
  if (
    (p.action === 'plugin') !== !!p.plugin ||
    (p.plugin && (!name(p.plugin.id) || !name(p.plugin.schedule) || !/^[a-f0-9]{64}$/.test(p.plugin.revision)))
  )
    throw Error('Unpinned plugin');
  if (['task', 'plugin', 'project'].includes(p.action) && p.limit > 24) throw Error('Excessive action rate');
}
function open(h: Host, create = false) {
  checkAgentRoot(h.dir);
  const root = join(h.dir, 'private-records');
  if (create) mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!create && !existsSync(join(root, 'master.key'))) throw Error('Missing vault');
  const v = new Vault(root);
  bindReviewStore(h.db, h.agent, v);
  if (create)
    h.db
      .exec(`CREATE TABLE IF NOT EXISTS native_work(id TEXT PRIMARY KEY,source TEXT UNIQUE,version INTEGER,state TEXT,due INTEGER,next INTEGER,day INTEGER,n INTEGER,failures INTEGER,claim INTEGER);
 CREATE TABLE IF NOT EXISTS native_versions(id TEXT,version INTEGER,body TEXT,PRIMARY KEY(id,version));
 CREATE TABLE IF NOT EXISTS native_runs(id TEXT,version INTEGER,due INTEGER,status TEXT,finished INTEGER,result TEXT,PRIMARY KEY(id,version,due));`);
  return v;
}
function exists(db: DatabaseSync) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='native_work'").get();
}
const aad = (h: Host, id: string, version: number, suffix = '') => JSON.stringify(['work75', h.agent, id, version, suffix]);
function load(h: Host, v: Vault, id: string, version: number) {
  const row = h.db.prepare('select body from native_versions where id=? and version=?').get(id, version);
  if (!row) throw Error('Missing version');
  const p: Program = JSON.parse(v.unseal(String(row.body), aad(h, id, version)));
  validateProgram(h.agent, p);
  if (p.id !== id || p.version !== version) throw Error('Wrong program');
  return p;
}
function transaction<T>(db: DatabaseSync, action: () => T) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const ret = action();
    db.exec('COMMIT');
    return ret;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
export function controlVault(h: Host) {
  return open(h);
}
export function enroll(h: Host, p: Program) {
  validateProgram(h.agent, p);
  transaction(h.db, () => {
    const v = open(h, true);
    if (
      h.db.prepare("select 1 from sqlite_master where type='table' and name='portable_jobs'").get() &&
      h.db.prepare('select 1 from portable_jobs where agent=? and source=?').get(h.agent, p.source)
    )
      throw Error('Source already scheduled');
    const old = h.db.prepare('select * from native_work where id=?').get(p.id);
    if (
      old &&
      (old.source !== p.source || !['suspended', 'cancelled', 'completed', 'expired', 'confirmed', 'abandoned'].includes(String(old.state)))
    )
      throw Error('Suspend and reconcile before upgrade');
    if (p.version !== Number(old?.version ?? 0) + 1) throw Error('Wrong revision');
    h.db.prepare('insert into native_versions values(?,?,?)').run(p.id, p.version, v.seal(JSON.stringify(p), aad(h, p.id, p.version)));
    h.db
      .prepare(
        `insert into native_work values(?,?,?,'suspended',?,?,0,0,0,0)
   on conflict(id) do update set version=excluded.version,state='suspended',due=excluded.due,next=excluded.next,failures=0`,
      )
      .run(p.id, p.source, p.version, p.due, p.due);
  });
}
export function rollbackProgram(h: Host, id: string, version: number, due: number, until: number) {
  const v = open(h);
  const row = h.db.prepare('select version from native_work where id=?').get(id);
  if (!row || version >= Number(row.version)) throw Error('Invalid rollback');
  enroll(h, { ...load(h, v, id, version), version: Number(row.version) + 1, due, until });
}
export function reviewState(h: Host) {
  if (!exists(h.db)) return [];
  const v = open(h);
  return h.db
    .prepare('select * from native_work order by id')
    .all()
    .map((r) => {
      const p = load(h, v, String(r.id), Number(r.version));
      return {
        id: p.id,
        version: p.version,
        state: String(r.state),
        action: p.action,
        trigger: p.trigger ?? 'timer',
        due: Number(r.due),
        next: Number(r.next),
        failures: Number(r.failures),
        runs: Number(r.n),
      };
    });
}
export function workLog(h: Host, id: string) {
  const v = open(h);
  return h.db
    .prepare('select * from native_runs where id=? order by finished desc limit 100')
    .all(id)
    .map((r) => {
      const p = load(h, v, id, Number(r.version));
      let held = withdrawn(v, h.agent, [p.source]);
      if (p.input)
        try {
          held = held || readField(h, p.input.name).revision !== p.input.revision;
        } catch {
          held = true;
        }
      return { ...r, result: !held && r.result ? v.unseal(String(r.result), aad(h, id, Number(r.version), String(r.due))) : '' };
    });
}
export function nextDue(p: Program, due: number, now: number) {
  if (!recurring(p)) return now + 180000;
  if (p.calendar) return calendarNext(p.calendar, now);
  if (!p.minutes) return 0;
  const step = p.minutes * 60000;
  return due + (Math.floor((now - due) / step) + 1) * step;
}
export function changeProgram(
  h: Host,
  id: string,
  op: 'resume' | 'suspend' | 'cancel' | 'confirmed' | 'abandoned',
  now = Date.now(),
  occurrence?: number,
) {
  transaction(h.db, () => {
    const v = open(h),
      row = h.db.prepare('select * from native_work where id=?').get(id);
    if (!row) throw Error('Missing workload');
    const p = load(h, v, id, Number(row.version)),
      state = String(row.state);
    let due = Number(row.due),
      next: string;
    if (op === 'resume' && state === 'suspended' && p.until > now) {
      if (due < now && recurring(p)) due = nextDue(p, due, now);
      if (!due || due >= p.until) throw Error('Missed schedule');
      next = 'ready';
    } else if (op === 'suspend' && state === 'ready') next = 'suspended';
    else if (op === 'cancel' && ['suspended', 'ready'].includes(state)) next = 'cancelled';
    else if (['confirmed', 'abandoned'].includes(op) && state === 'uncertain' && occurrence === due) {
      next = op;
      h.db.prepare('update native_runs set status=?,finished=? where id=? and version=? and due=?').run(next, now, id, p.version, due);
    } else throw Error('Invalid transition');
    h.db.prepare('update native_work set state=?,due=?,next=? where id=?').run(next, due, due, id);
  });
}
const busy = new WeakSet<DatabaseSync>();
export async function dispatch(h: Runtime, trigger: Trigger, now: number, only?: string) {
  const { db } = h;
  if (!exists(db) || busy.has(db) || !stamp(now)) return;
  busy.add(db);
  try {
    const v = open(h);
    transaction(db, () => {
      db.prepare("update native_runs set status='uncertain' where status='running' and finished<?").run(now - 900000);
      db.prepare("update native_work set state='uncertain' where state='running' and claim<?").run(now - 900000);
    });
    const day = Math.floor(now / 86400000);
    let ran = 0;
    for (const r of db.prepare("select * from native_work where state='ready' and next<=? order by next,id").all(now)) {
      const id = String(r.id),
        due = Number(r.due),
        version = Number(r.version);
      if (only && id !== only) continue;
      const p = load(h, v, id, version);
      if ((p.trigger ?? 'timer') !== trigger) continue;
      if (now >= p.until) {
        db.prepare("update native_work set state='expired' where id=? and state='ready' and version=?").run(id, version);
        continue;
      }
      if (Number(r.day) === day && Number(r.n) >= p.limit) continue;
      if (ran >= 4) break;
      ran++;
      if (withdrawn(v, h.agent, [p.source])) {
        db.prepare("update native_work set state='suspended' where id=? and state='ready' and version=?").run(id, version);
        continue;
      }
      if ((h.allow && !h.allow(p)) || !(p.action === 'notify' ? h.send : h.handle)) {
        const n = Number(r.failures) + 1;
        db.prepare("update native_work set state=?,failures=?,next=? where id=? and state='ready' and version=?").run(
          n >= 5 ? 'suspended' : 'ready',
          n,
          now + 60000 * 2 ** Math.min(n, 5),
          id,
          version,
        );
        continue;
      }
      const watermark = 'work75-' + digest(h.agent + '|' + p.source);
      const last = Number(v.get(watermark) ?? 0);
      if (!(last < due)) {
        db.prepare("update native_work set state='uncertain' where id=? and state='ready' and version=?").run(id, version);
        continue;
      }
      const claimed = transaction(db, () => {
        if (
          !db
            .prepare(
              "update native_work set state='running',claim=?,day=?,n=? where id=? and version=? and state='ready' and due=? and next<=?",
            )
            .run(now, day, Number(r.day) === day ? Number(r.n) + 1 : 1, id, version, due, now).changes
        )
          return false;
        db.prepare("insert into native_runs values(?,?,?,'running',?,null)").run(id, version, due, now);
        return true;
      });
      if (!claimed) continue;
      let status = 'completed',
        sealed: string | null = null;
      try {
        // Reserve the occurrence before an effect. Missing acknowledgements require an operator.
        v.set(watermark, String(due));
        if (p.action === 'notify') {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              h.send!(p.route!, p.body),
              new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(Error('Receipt timeout')), 60000);
                timer.unref();
              }),
            ]);
            status = 'acknowledged';
          } finally {
            clearTimeout(timer);
          }
        } else {
          const result = await h.handle!(p, AbortSignal.timeout(60000));
          if (typeof result !== 'string' || result.length > 4000) throw Error('Unexpected result');
          sealed = v.seal(result, aad(h, id, version, String(due)));
        }
      } catch {
        status = 'uncertain';
      }
      let next = 0;
      if (status !== 'uncertain')
        try {
          next = nextDue(p, due, now);
        } catch {
          status = 'uncertain';
        }
      transaction(db, () => {
        if (
          !db
            .prepare(
              "update native_work set state=?,due=?,next=?,failures=0 where id=? and version=? and due=? and state='running' and claim=?",
            )
            .run(
              next && next < p.until ? 'ready' : status === 'uncertain' ? 'uncertain' : 'completed',
              next || due,
              next || due,
              id,
              version,
              due,
              now,
            ).changes
        )
          return;
        db.prepare('update native_runs set status=?,finished=?,result=? where id=? and version=? and due=?').run(
          status,
          now,
          sealed,
          id,
          version,
          due,
        );
      });
    }
    return ran;
  } finally {
    busy.delete(db);
  }
}
export function pulse(h: Runtime, now: number) {
  return dispatch(h, 'timer', now);
}

export interface Field {
  name: string;
  kind: 'note' | 'cursor' | 'metric' | 'document';
  revision: number;
  text: string;
  when: number;
  source: string;
  expires?: number;
}
function fieldTable(h: Host) {
  h.db.exec('create table if not exists reviewed_fields(k text,revision integer,body text,primary key(k,revision))');
}
export function putField(h: Host, f: Field) {
  if (
    !name(f.name) ||
    !['note', 'cursor', 'metric', 'document'].includes(f.kind) ||
    !stamp(f.when) ||
    !Number.isSafeInteger(f.revision) ||
    f.revision < 1 ||
    typeof f.text !== 'string' ||
    f.text.length > 4000 ||
    !permitted(f.text.trim()) ||
    !/^[a-f0-9]{64}$/.test(f.source) ||
    (f.expires !== undefined && (!stamp(f.expires) || f.expires <= f.when))
  )
    throw Error('Invalid field');
  transaction(h.db, () => {
    const v = open(h, true);
    fieldTable(h);
    const k = digest(JSON.stringify([h.agent, f.name]));
    const old = h.db.prepare('select max(revision) as n from reviewed_fields where k=?').get(k);
    if (Number(old?.n ?? 0) + 1 !== f.revision) throw Error('Stale field');
    h.db.prepare('insert into reviewed_fields values(?,?,?)').run(k, f.revision, v.seal(JSON.stringify(f), aad(h, k, f.revision, 'field')));
  });
}
export function readField(h: Host, id: string, now = Date.now()) {
  const v = open(h);
  if (!name(id)) throw Error('Invalid field');
  const k = digest(JSON.stringify([h.agent, id]));
  const row = h.db.prepare('select * from reviewed_fields where k=? order by revision desc limit 1').get(k);
  if (!row) throw Error('Missing field');
  const f: Field = JSON.parse(v.unseal(String(row.body), aad(h, k, Number(row.revision), 'field')));
  if (
    f.name !== id ||
    f.revision !== Number(row.revision) ||
    !(now >= f.when && now < (f.expires ?? Infinity)) ||
    withdrawn(v, h.agent, [f.source])
  )
    throw Error('Unavailable field');
  return f;
}
