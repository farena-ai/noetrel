import { sealResult, openResult } from './work-result.ts';
import { reserve, deliveries } from './delivery.ts';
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
export { ingest, projection, repairEvidence } from './evidence-links.ts';
export { restoreTrial } from './workflow-actions.ts';
import { stagePipeline } from './effect-contract.ts';
import {
  bindProgramToMigrationSnapshot,
  migrationExecutionGate,
  onOwnershipLoss,
  PreTransportBlockedError,
} from './cutover.ts';
import {
  reserveDynamicDispatch,
  sanitizeDynamicPayload,
  validateDynamicPolicy,
  verifyDynamicContract,
  type DynamicDeliveryPolicy,
} from './dynamic-delivery.ts';
import { OPERATIONAL_CONTRACTS, TELEGRAM_PLACEHOLDER_RE, verifyOperationContract, type OperationalArea } from './processors.ts';
export interface Program {
  portable?: string;
  pipeline?: { module: string; cursor: string };
  work?: boolean;
  steps?: WorkflowStep[];
  contract?: { revision: string; inventory: string; approval: string; room?: string; dynamic?: string; operation?: string };
  dynamicDelivery?: DynamicDeliveryPolicy;
  operation?: { area: OperationalArea; params?: Record<string, unknown> };
  migration?: { sourceFingerprint: string; epoch?: number; generation?: number };
  agent: string;
  id: string;
  version: number;
  source: string;
  action:
    'repair-index' | 'monitor' | 'maintain' | 'summarize' | 'reflect' | 'explore' | 'project' | 'notify' | 'task' | 'plugin' | 'relay';
  input?: { name: string; revision: number };
  body: string;
  due: number;
  until: number;
  limit: number;
  trigger?: Trigger;
  minutes?: number;
  intervalFrom?: 'phase' | 'completion';
  calendar?: { expr: string; zone: string };
  route?: { channel: 'discord' | 'telegram' | 'discord-room'; account?: string; recipient: string; guild?: string };
  model?: { provider: string; name: string; tokens: number; endpoint?: string };
  plugin?: { id: string; schedule: string; revision: string };
}
export interface Host {
  db: DatabaseSync;
  dir: string;
  agent: string;
}
export interface Runtime extends Host {
  finishedAt?: () => number;
  /** Real wall-clock observation timestamp (used by offline schedule replay so projected due times never write future executed_at). */
  observedAt?: () => number;
  /** Explicit execution mode persisted on delivery evidence ('live-window' vs 'projected-schedule'). */
  executionMode?: () => 'live-window' | 'projected-schedule';
  send?: (route: NonNullable<Program['route']>, text: string, signal: AbortSignal) => Promise<void>;
  produceDynamic?: (
    p: Program,
    signal: AbortSignal,
  ) => Promise<{ sourceScope: string; text: string; forbiddenSecrets?: string[]; protectedTokens?: string[] } | null>;
  handle?: (p: Program, signal: AbortSignal) => Promise<string>;
  allow?: (p: Program) => boolean;
  observed?: (p: Program, due: number, at: number, status: string) => void;
  suppress?: (p: Program) => boolean;
}
const name = (v: string) => typeof v === 'string' && /^[a-z][a-z0-9_-]{1,39}$/.test(v);
const stamp = (v: number) => Number.isSafeInteger(v) && v > 0 && v <= 8640000000000000;
const recurring = (p: Program) => (p.trigger ?? 'timer') === 'timer';
// Include the reviewed payload and schedule so edits and rollback versions need a fresh room decision.
export function roomBinding(p: Program) {
  const { contract, ...program } = p;
  return digest(JSON.stringify([program, contract?.revision, contract?.inventory, contract?.approval]));
}
function requireRoomReview(p: Program) {
  if (p.route?.channel === 'discord-room' && p.contract?.room !== roomBinding(p)) throw Error('Room review required');
}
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
    !['repair-index', 'monitor', 'maintain', 'summarize', 'reflect', 'explore', 'project', 'notify', 'task', 'plugin', 'relay'].includes(
      p.action,
    ) ||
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
    p.pipeline &&
    (!p.input ||
      !name(p.pipeline.cursor) ||
      p.action !== 'notify' ||
      !p.route?.account ||
      typeof p.pipeline.module !== 'string' ||
      !/^[a-f0-9]{64}$/.test(p.pipeline.module))
  )
    throw Error('Invalid effect contract');
  if (
    p.input &&
    ((!p.pipeline && !['summarize', 'reflect', 'explore', 'maintain'].includes(p.action)) ||
      !name(p.input.name) ||
      !Number.isSafeInteger(p.input.revision) ||
      p.input.revision < 1)
  )
    throw Error('Invalid input');
  if (p.work !== undefined && typeof p.work !== 'boolean') throw Error('Invalid work context');
  if (p.intervalFrom !== undefined && (!['completion', 'phase'].includes(p.intervalFrom) || !p.minutes || !recurring(p)))
    throw Error('Interval anchor requires a timer');
  if (
    p.portable !== undefined &&
    (!['monitor', 'notify', 'task', 'repair-index', 'summarize'].includes(p.action) ||
      typeof p.portable !== 'string' ||
      !/^[a-f0-9]{64}$/.test(p.portable))
  )
    throw Error('Invalid portable binding');
  validateSteps(p);
  if (
    p.contract &&
    ![p.contract.revision, p.contract.inventory, p.contract.approval].every((x) => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x))
  )
    throw Error('Invalid contract');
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
      (!['telegram', 'discord', 'discord-room'].includes(p.route.channel) ||
        (p.route.channel === 'discord-room'
          ? ![p.route.account, p.route.guild, p.route.recipient].every((x) => typeof x === 'string' && /^[1-9][0-9]{16,19}$/.test(x)) ||
            !!(p.pipeline || p.portable || p.steps || p.input)
          : p.route.guild !== undefined || p.contract?.room !== undefined) ||
        (p.route.account !== undefined && (typeof p.route.account !== 'string' || !/^[1-9][0-9]{0,21}$/.test(p.route.account))) ||
        typeof p.route.recipient !== 'string' ||
        !/^[1-9][0-9]{0,21}$/.test(p.route.recipient) ||
        p.limit > 24))
  )
    throw Error('Unverified route');
  if (p.dynamicDelivery !== undefined) {
    if (p.action !== 'notify' || !p.route) throw Error('Dynamic delivery requires notify route');
    validateDynamicPolicy(p.dynamicDelivery);
  } else if (p.contract?.dynamic !== undefined) {
    throw Error('Unexpected dynamic delivery contract');
  } else if (p.action === 'notify' && TELEGRAM_PLACEHOLDER_RE.test(p.body.trim())) {
    throw Error('Refused placeholder static notification body');
  }
  if (p.operation !== undefined) {
    if (!p.operation || !OPERATIONAL_CONTRACTS[p.operation.area] || p.action === 'notify') {
      throw Error('Invalid operational processor');
    }
  } else if (p.contract?.operation !== undefined) {
    throw Error('Unexpected operational contract');
  }
  if (p.migration !== undefined) {
    if (
      !p.migration ||
      typeof p.migration.sourceFingerprint !== 'string' ||
      !/^[0-9a-f]{64}$/.test(p.migration.sourceFingerprint) ||
      (p.migration.epoch !== undefined && (!Number.isSafeInteger(p.migration.epoch) || p.migration.epoch < 1)) ||
      (p.migration.generation !== undefined && (!Number.isSafeInteger(p.migration.generation) || p.migration.generation < 1))
    ) {
      throw Error('Invalid migration binding');
    }
  }
  if (
    ['reflect', 'explore'].includes(p.action) !== !!p.model ||
    (p.model &&
      ((p.model.endpoint !== undefined && !/^[a-f0-9]{64}$/.test(p.model.endpoint)) ||
        !p.model.provider ||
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
  if (['repair-index', 'task', 'plugin', 'project'].includes(p.action) && p.limit > 24) throw Error('Excessive action rate');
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
  requireRoomReview(p);
  verifyDynamicContract(p);
  verifyOperationContract(p);
  if (p.id !== id || p.version !== version) throw Error('Wrong program');
  return p;
}
function transaction<T>(db: DatabaseSync, action: () => T) {
  try {
    db.exec('PRAGMA busy_timeout = 5000');
  } catch {
    /* ignore if already in transaction */
  }
  if (db.isTransaction) {
    db.exec('savepoint workflow_write');
    try {
      const value = action();
      db.exec('release workflow_write');
      return value;
    } catch (e) {
      db.exec('rollback to workflow_write;release workflow_write');
      throw e;
    }
  }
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
export function controlVault(h: Host, initialize = false) {
  return open(h, initialize);
}
function checkedSecond(value: unknown): number | null {
  if (value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 59) throw Error('Expected a second from 0 to 59 or null');
  return value;
}
function cadence(v: Vault, agent: string) {
  const raw = v.get('timer-cadence');
  if (raw === undefined) return null;
  const saved = JSON.parse(raw);
  if (saved.agent !== agent) throw Error('Wrong timer owner');
  return checkedSecond(saved.second);
}
export function timerCadence(h: Host) {
  return cadence(open(h), h.agent);
}
export function setTimerCadence(h: Host, value: unknown) {
  const second = checkedSecond(value);
  const v = open(h);
  v.set('timer-cadence', JSON.stringify({ agent: h.agent, second }));
  return cadence(v, h.agent);
}
export function enroll(h: Host, p: Program) {
  validateProgram(h.agent, p);
  requireRoomReview(p);
  verifyDynamicContract(p);
  verifyOperationContract(p);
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
    // Bind migrated programs durably to the active migration snapshot & generation (rejecting mismatched snapshots!).
    bindProgramToMigrationSnapshot(h.db, h.agent, h.dir, {
      programId: p.id,
      version: p.version,
      sourceRevision: p.contract?.revision ?? p.source,
      explicitSourceFingerprint: p.migration?.sourceFingerprint,
      explicitEpoch: p.migration?.epoch,
      explicitGeneration: p.migration?.generation,
    });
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
export function deliveryHistory(h: Host, id: string) {
  open(h);
  return deliveries(h.db, h.agent, id);
}
export function workLog(h: Host, id: string, occurrence?: number) {
  const v = open(h);
  const runs = occurrence === undefined
    ? h.db.prepare('select * from native_runs where id=? order by finished desc limit 100').all(id)
    : h.db.prepare('select * from native_runs where id=? and due=?').all(id, occurrence);
  return runs.map((r) => {
    const p = load(h, v, id, Number(r.version));
    let held = withdrawn(v, h.agent, [p.source]);
    if (p.input)
      try {
        held = held || readField(h, p.input.name).revision !== p.input.revision;
      } catch {
        held = true;
      }
    return { ...r, result: !held && r.result ? openResult(v, aad(h, id, Number(r.version), String(r.due)), String(r.result)) : '' };
  });
}
export function nextDue(p: Program, due: number, now: number) {
  if (!recurring(p)) return now + 180000;
  if (p.calendar) return calendarNext(p.calendar, now);
  if (!p.minutes) return 0;
  const step = p.minutes * 60000;
  if (p.intervalFrom === 'completion') return now + step;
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
    if (op === 'resume') {
      const gate = migrationExecutionGate(h.db, h.agent, {
        dir: h.dir,
        programId: id,
        programVersion: Number(row.version),
        route: p.route,
        expectedEpoch: p.migration?.epoch,
        expectedSourceFingerprint: p.migration?.sourceFingerprint,
        expectedGeneration: p.migration?.generation,
        migrationBound: Boolean(p.migration),
      });
      if (!gate.allowed) throw Error(`Migration ownership denied: ${gate.reason ?? 'inactive'}`);
      if (state !== 'suspended' || !(p.until > now)) throw Error('Invalid transition');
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
export type WorkflowStep = 'integrity' | 'inspect' | 'consolidate' | 'checkpoint';
function validateSteps(p: Program) {
  if (p.steps === undefined) return;
  if (
    !Array.isArray(p.steps) ||
    !p.steps.length ||
    p.steps.length > 4 ||
    new Set(p.steps).size !== p.steps.length ||
    p.steps.some((x) => !['integrity', 'inspect', 'consolidate', 'checkpoint'].includes(x)) ||
    (p.steps.includes('checkpoint') && p.steps.at(-1) !== 'checkpoint') ||
    (p.steps.includes('inspect') && !p.input) ||
    (p.steps.includes('consolidate') &&
      (!p.steps.includes('inspect') || p.steps.indexOf('inspect') > p.steps.indexOf('consolidate') || p.action !== 'maintain'))
  )
    throw Error('Invalid workflow sequence');
}
const sequence = new WeakMap<DatabaseSync, Map<string, AbortController>>();
export function stopWork(h: Host, id: string) {
  const current = sequence.get(h.db)?.get(id);
  if (!current) return false;
  open(h);
  current.abort();
  return true;
}
export function effects(h: Host, id: string, now = Date.now()) {
  if (!exists(h.db) || !h.db.prepare("select 1 from sqlite_master where type='table' and name='native_effects'").get()) return [];
  const v = open(h);
  return h.db
    .prepare('select * from native_effects where id=? order by due desc,position limit 200')
    .all(id)
    .map((row) => {
      const payload = JSON.parse(v.unseal(String(row.body), aad(h, id, Number(row.version), 'effect-' + row.due + '-' + row.position)));
      if (withdrawn(v, h.agent, payload.refs) || payload.expires <= now) return { position: row.position, due: row.due, held: true };
      return payload;
    });
}
function stage(h: Host, p: Program, due: number, now: number, signal: AbortSignal) {
  const records: { step: string; value: string }[] = [];
  const v = open(h);
  let input: Field | undefined;
  for (const step of p.steps ?? []) {
    signal.throwIfAborted();
    if (step === 'checkpoint') continue;
    if (step === 'integrity') {
      if (h.db.prepare('pragma quick_check(1)').get()?.quick_check !== 'ok') throw Error('Invalid store');
      records.push({ step, value: 'ok' });
    } else if (step === 'inspect') {
      input = readField(h, p.input!.name, now);
      if (input.revision !== p.input!.revision) throw Error('Changed field');
      records.push({ step, value: digest(JSON.stringify(input)) });
    } else if (step === 'consolidate') {
      if (!input || input.kind !== 'note' || !permitted(input.text)) throw Error('Missing reviewed input');
      records.push({
        step,
        value: JSON.stringify({
          category: 'proposed',
          interpretation: 'reported',
          when: input.when,
          source: input.source,
          run: p.source,
          occurrence: digest(JSON.stringify([h.agent, p.source, p.version, due])),
          provenance: input.provenance ?? null,
          link: input.provenance ? 'pending' : 'unbound',
          due,
          text: input.text,
        }),
      });
    }
  }
  return (status: string, receipt: string) => {
    if (signal.aborted || status === 'uncertain') return;
    const refs = [
      p.source,
      ...(input ? [input.source, ...(input.provenance?.events ?? []), ...(input.provenance ? [input.provenance.revision] : [])] : []),
    ];
    if (withdrawn(v, h.agent, refs)) throw Error('Withdrawn');
    if (p.steps?.includes('checkpoint')) records.push({ step: 'checkpoint', value: String(due) });
    const route = p.route ? digest(JSON.stringify([h.agent, p.route])) : null;
    records.push({ step: p.action, value: digest(JSON.stringify([h.agent, p.source, p.version, due, route, p.body, status, receipt])) });
    const save = h.db.prepare('insert into native_effects values(?,?,?,?,?)');
    for (const [i, r] of records.entries()) {
      const entry = { ...r, due, refs, route, expires: Math.min(p.until, input?.expires ?? Infinity), version: p.version };
      save.run(p.id, p.version, due, i, v.seal(JSON.stringify(entry), aad(h, p.id, p.version, 'effect-' + due + '-' + i)));
    }
  };
}

// Only the occupancy bit is shared. Keep waiting turns unclaimed in their own agent databases.
let modelBusy = false;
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
    db.exec(
      'create table if not exists native_effects(id text,version integer,due integer,position integer,body text,primary key(id,version,due,position))',
    );
    const day = Math.floor(now / 86400000);
    // Gate eligibility only. Leases, expiry, daily limits and completion use the actual clock.
    const second = trigger === 'timer' ? cadence(v, h.agent) : null;
    const cutoff = second === null ? now : Math.floor((now - second * 1000) / 60000) * 60000 + second * 1000;
    let ran = 0;
    for (const r of db.prepare("select * from native_work where state='ready' and next<=? order by next,id").all(cutoff)) {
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
      if (p.model && modelBusy) continue;
      if (ran >= 4) break;
      let denied = false;
      if (p.portable)
        try {
          if (p.action === 'notify' && !h.allow) throw Error('Owner delivery policy required');
          (await import('./portable710.ts')).lease(h, p, now, due);
        } catch {
          denied = true;
        }
      if (denied || withdrawn(v, h.agent, [p.source])) {
        db.prepare("update native_work set state='suspended' where id=? and state='ready' and version=?").run(id, version);
        continue;
      }
      // 9.4.2 Blocker 1: Enforce exclusive-writer ownership + snapshot/generation binding BEFORE claiming or consuming!
      const ownerGate = migrationExecutionGate(db, h.agent, {
        dir: h.dir,
        programId: id,
        programVersion: version,
        route: p.route,
        expectedEpoch: p.migration?.epoch,
        expectedSourceFingerprint: p.migration?.sourceFingerprint,
        expectedGeneration: p.migration?.generation,
        migrationBound: Boolean(p.migration),
      });
      if (!ownerGate.allowed) {
        continue;
      }
      ran++;
      const activeEpoch = ownerGate.managed ? ownerGate.epoch : undefined;
      const activeFp = ownerGate.managed ? (ownerGate.sourceFingerprint ?? undefined) : undefined;
      const activeGen = ownerGate.managed ? ownerGate.generation : undefined;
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
        // Re-verify exclusive ownership + snapshot/generation inside the atomic claim transaction.
        const gClaim = migrationExecutionGate(db, h.agent, {
          dir: h.dir,
          programId: id,
          programVersion: version,
          route: p.route,
          expectedEpoch: activeEpoch,
          expectedSourceFingerprint: activeFp ?? p.migration?.sourceFingerprint,
          expectedGeneration: activeGen ?? p.migration?.generation,
          migrationBound: Boolean(p.migration),
        });
        if (!gClaim.allowed) return false;
        if (
          !db
            .prepare(
              "update native_work set state='running',claim=?,day=?,n=? where id=? and version=? and state='ready' and due=? and next<=?",
            )
            .run(now, day, Number(r.day) === day ? Number(r.n) + 1 : 1, id, version, due, now).changes
        )
          return false;
        // Allow retry of a previously pre-transport 'blocked' occurrence (never overwrite completed/acknowledged/uncertain/running!).
        db.prepare("delete from native_runs where id=? and version=? and due=? and status='blocked'").run(id, version, due);
        db.prepare("insert into native_runs values(?,?,?,'running',?,null)").run(id, version, due, now);
        return true;
      });
      if (!claimed) continue;
      const controller = new AbortController(),
        signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
      const unsubscribeOwnership = onOwnershipLoss(h.agent, () => controller.abort());
      const running = sequence.get(h.db) ?? new Map<string, AbortController>();
      sequence.set(h.db, running);
      running.set(id, controller);
      let persist: ReturnType<typeof stage> | undefined,
        receipt = '';
      let complete: ((status: string) => void) | undefined;
      let dynamicCommit: ((s: 'acknowledged' | 'uncertain' | 'rejected') => void) | undefined;
      let status = 'completed',
        sealed: string | null = null;
      let deliveredText: string | null = null;
      let transportCrossed = false;
      let blockedBeforeEffect = false;

      const assertStillOwned = () => {
        if (signal.aborted) throw new PreTransportBlockedError('Execution aborted');
        const g = migrationExecutionGate(db, h.agent, {
          dir: h.dir,
          programId: id,
          programVersion: version,
          route: p.route,
          expectedEpoch: activeEpoch,
          expectedSourceFingerprint: activeFp ?? p.migration?.sourceFingerprint,
          expectedGeneration: activeGen ?? p.migration?.generation,
          migrationBound: Boolean(p.migration),
        });
        if (!g.allowed) throw new PreTransportBlockedError(g.reason ?? 'Migration ownership lost');
      };

      try {
        // Reserve the occurrence before an effect. Missing acknowledgements require an operator.
        persist = stage(h, p, due, now, signal);
        if (h.allow && !h.allow(p)) throw new PreTransportBlockedError('Permission changed');
        assertStillOwned();
        if (h.suppress?.(p)) {
          v.set(watermark, String(due));
          status = 'silent';
        } else if (p.action === 'notify') {
          let payloadText = p.body;
          if (p.dynamicDelivery) {
            verifyDynamicContract(p);
            if (!h.produceDynamic) throw new PreTransportBlockedError('Missing dynamic producer');
            const produced = await h.produceDynamic(p, signal);
            assertStillOwned();
            if (!produced) {
              v.set(watermark, String(due));
              status = 'silent';
            } else {
              const sanitized = sanitizeDynamicPayload({
                rawText: produced.text,
                policy: p.dynamicDelivery,
                sourceScope: produced.sourceScope,
                ...(produced.forbiddenSecrets ? { forbiddenSecrets: produced.forbiddenSecrets } : {}),
                ...(produced.protectedTokens ? { protectedTokens: produced.protectedTokens } : {}),
              });
              if (!sanitized.ok) throw new PreTransportBlockedError(sanitized.reason);
              const dyn = reserveDynamicDispatch(db, p, sanitized.contentDigest, now);
              if (!dyn.allowed) {
                if (dyn.reason.includes('Uncertain')) throw new PreTransportBlockedError(dyn.reason);
                v.set(watermark, String(due));
                status = 'silent';
              } else {
                payloadText = sanitized.text;
                dynamicCommit = dyn.commit;
              }
            }
          }
          if (status !== 'silent') {
            // Revalidate ownership atomically right before reserving delivery & advancing watermark.
            complete = transaction(db, () => {
              assertStillOwned();
              v.set(watermark, String(due));
              const ack = reserve(db, h.agent, p.id, p.source, p.version, due, p.route!, payloadText);
              if (p.pipeline) stagePipeline(h, p, due, now);
              return ack;
            });
            transportCrossed = true;
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              await Promise.race([
                h.send!(p.route!, payloadText, signal),
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => {
                    controller.abort();
                    reject(Error('Receipt timeout'));
                  }, 60000);
                  timer.unref();
                }),
              ]);
              dynamicCommit?.('acknowledged');
              deliveredText = payloadText;
              status = 'acknowledged';
            } finally {
              clearTimeout(timer);
            }
          }
        } else {
          assertStillOwned();
          v.set(watermark, String(due));
          let task: Promise<string>;
          if (p.model) {
            modelBusy = true;
            task = Promise.resolve()
              .then(() => {
                assertStillOwned();
                if (h.allow && !h.allow(p)) throw new PreTransportBlockedError('Permission changed');
                return h.handle!(p, signal);
              })
              .finally(() => {
                modelBusy = false;
              });
          } else
            task = p.portable && p.action === 'monitor' ? (await import('./portable710.ts')).execute(h, p, now, due) : h.handle!(p, signal);
          const result = await Promise.race([
            task,
            new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(Error('Interrupted')), { once: true })),
          ]);
          receipt = result;
          if (typeof result !== 'string' || (p.action !== 'monitor' && result.length > 4000)) throw Error('Unexpected result');
          sealed = sealResult(v, aad(h, id, version, String(due)), result);
        }
      } catch (err) {
        if (!transportCrossed && err instanceof PreTransportBlockedError) {
          blockedBeforeEffect = true;
          dynamicCommit?.('rejected');
          status = 'blocked';
        } else {
          status = 'uncertain';
        }
      } finally {
        unsubscribeOwnership();
      }
      running.delete(id);
      if (signal.aborted && !blockedBeforeEffect) status = 'uncertain';
      let next = 0,
        finished = now;
      if (status !== 'uncertain' && status !== 'blocked')
        try {
          if (p.intervalFrom === 'completion') {
            finished = h.finishedAt?.() ?? now;
            if (!stamp(finished) || finished < now) {
              finished = now;
              throw Error('Invalid completion time');
            }
          }
          next = nextDue(p, due, finished);
        } catch {
          status = 'uncertain';
        }
      transaction(db, () => {
        if (blockedBeforeEffect) {
          // Pre-transport block/validation failure: leave occurrence unconsumed (or ready for retry once fixed/authorized)
          // and never fabricate an uncertain external delivery receipt.
          db.prepare("update native_runs set status='blocked',finished=? where id=? and version=? and due=? and status='running'").run(
            now,
            id,
            version,
            due,
          );
          const curGate = migrationExecutionGate(db, h.agent, {
            dir: h.dir,
            programId: id,
            programVersion: version,
            route: p.route,
            expectedEpoch: p.migration?.epoch,
            expectedSourceFingerprint: p.migration?.sourceFingerprint,
            expectedGeneration: p.migration?.generation,
            migrationBound: Boolean(p.migration),
          });
          db.prepare(
            "update native_work set state=?,claim=0,next=?,n=case when n>0 then n-1 else 0 end where id=? and version=? and state='running'",
          ).run(curGate.allowed ? 'ready' : 'ready', curGate.allowed ? now + 60000 : due, id, version);
          return;
        }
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
        complete?.(status);
        persist?.(status, receipt);
        if (p.action === 'notify' && p.route && status === 'acknowledged' && deliveredText !== null) {
          db.exec(`
            CREATE TABLE IF NOT EXISTS ops_delivery_evidence(
              agent TEXT NOT NULL,
              program_id TEXT NOT NULL,
              version INTEGER NOT NULL DEFAULT 1,
              source_digest TEXT NOT NULL,
              due INTEGER NOT NULL,
              route_hash TEXT NOT NULL,
              channel TEXT NOT NULL,
              account TEXT,
              guild TEXT,
              recipient TEXT NOT NULL,
              payload_digest TEXT NOT NULL,
              payload_text TEXT NOT NULL,
              status TEXT NOT NULL,
              executed_at INTEGER NOT NULL,
              execution_mode TEXT NOT NULL DEFAULT 'live-window',
              inbound_event_id TEXT,
              reply_message_id TEXT,
              inbound_event_digest TEXT,
              PRIMARY KEY(agent, program_id, due)
            );
          `);
          const delCols = new Set(
            (db.prepare('PRAGMA table_info(ops_delivery_evidence)').all() as { name: string }[]).map((c) => String(c.name)),
          );
          if (!delCols.has('version')) db.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN version INTEGER NOT NULL DEFAULT 1');
          if (!delCols.has('account')) db.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN account TEXT');
          if (!delCols.has('guild')) db.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN guild TEXT');
          if (!delCols.has('execution_mode')) db.exec("ALTER TABLE ops_delivery_evidence ADD COLUMN execution_mode TEXT NOT NULL DEFAULT 'live-window'");
          if (!delCols.has('inbound_event_id')) db.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN inbound_event_id TEXT');
          if (!delCols.has('reply_message_id')) db.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN reply_message_id TEXT');
          if (!delCols.has('inbound_event_digest')) db.exec('ALTER TABLE ops_delivery_evidence ADD COLUMN inbound_event_digest TEXT');
          const observedTs = h.observedAt ? h.observedAt() : finished;
          const execMode = h.executionMode ? h.executionMode() : 'live-window';
          db.prepare(
            `INSERT OR REPLACE INTO ops_delivery_evidence(
              agent, program_id, version, source_digest, due, route_hash, channel, account, guild, recipient, payload_digest, payload_text, status, executed_at, execution_mode
            ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          ).run(
            h.agent,
            p.id,
            p.version,
            p.contract?.revision ?? p.source,
            due,
            digest(JSON.stringify([h.agent, p.route])),
            p.route.channel,
            p.route.account ?? null,
            p.route.guild ?? null,
            p.route.recipient,
            digest(deliveredText),
            deliveredText,
            status,
            observedTs,
            execMode,
          );
        }
        db.prepare('update native_runs set status=?,finished=?,result=? where id=? and version=? and due=?').run(
          status,
          finished,
          sealed,
          id,
          version,
          due,
        );
      });
      h.observed?.(p, due, now, status);
    }
    return ran;
  } finally {
    busy.delete(db);
  }
}
// Yield between batches so other agents can run. Every pass still claims each occurrence in SQLite.
export async function drain(h: Runtime, clock: () => number, passes = 16) {
  for (let i = 0; i < passes; i++) {
    const n = await dispatch(h, 'timer', clock());
    if (n !== 4) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}
export function pulse(h: Runtime, now: number) {
  return dispatch(h, 'timer', now);
}

export interface Field {
  name: string;
  provenance?: {
    profile: string;
    subject: string;
    speaker: string;
    audience: string;
    events: string[];
    revision: string;
    correction?: string;
  };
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
  const pr = f.provenance;
  if (
    pr !== undefined &&
    (!pr ||
      !Array.isArray(pr.events) ||
      !pr.events.length ||
      pr.events.length > 64 ||
      new Set(pr.events).size !== pr.events.length ||
      ![
        pr.profile,
        pr.subject,
        pr.speaker,
        pr.audience,
        pr.revision,
        ...pr.events,
        ...(pr.correction === undefined ? [] : [pr.correction]),
      ].every((k) => typeof k === 'string' && /^[a-f0-9]{64}$/.test(k)))
  )
    throw Error('Invalid provenance');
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
    withdrawn(v, h.agent, [f.source, ...(f.provenance?.events ?? []), ...(f.provenance ? [f.provenance.revision] : [])])
  )
    throw Error('Unavailable field');
  return f;
}
type Floor = { agent: string; entries: [string, string][]; binding: string };
export function floor(h: Host): Floor {
  const v = open(h),
    entries = v.reviewMarks();
  const proof = h.db.prepare('select proof from private_review_owner where slot=1').get();
  if (!proof) throw Error('Missing binding');
  return { agent: h.agent, entries, binding: digest(String(proof.proof)) };
}
export function mergeFloor(h: Host, current: Floor) {
  const saved = floor(h),
    v = open(h);
  if (!current || current.agent !== h.agent || current.binding !== saved.binding || !Array.isArray(current.entries))
    throw Error('Wrong recovery checkpoint');
  const merged = new Map(saved.entries);
  for (const [key, value] of current.entries) {
    if (!/^withdraw-[a-f0-9]{64}$/.test(key) || value !== 'withdrawn') {
      if (!/^work75-[a-f0-9]{64}$/.test(key) || !stamp(Number(value)) || typeof value !== 'string') throw Error('Invalid watermark');
      if (Number(merged.get(key) ?? 0) > Number(value)) continue;
    }
    merged.set(key, value);
  }
  v.set('restore-pending', 'true');
  for (const [k, x] of merged) if (v.get(k) !== x) v.set(k, x);
  const after = v.reviewMarks();
  if (after.length !== merged.size || !after.every(([k, x]) => merged.get(k) === x)) throw Error('Incomplete withdrawal history');
  if (exists(h.db)) h.db.exec("UPDATE native_work SET state='suspended' WHERE state='ready'");
  if (h.db.prepare("select 1 from sqlite_master where type='table' and name='portable_jobs'").get())
    h.db.prepare("UPDATE portable_jobs SET status='suspended' WHERE agent=? AND kind='telegram' AND status='ready'").run(h.agent);
  v.set('restore-pending', 'false');
  return { count: after.length, receipt: digest(JSON.stringify(after)) };
}
