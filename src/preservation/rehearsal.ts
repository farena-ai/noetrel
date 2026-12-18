import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { replay } from './qualification.ts';
import { fingerprint as hash, valid } from './ledger78.ts';
import { compareEffects, type Effect } from './effect-contract.ts';
type Turn = Parameters<typeof replay>;
export interface Simulation {
  agent: string;
  programs: Turn[0];
  start: number;
  days: number;
  events: Turn[3];
  scenario?: Turn[4];
  expected?: string;
  effects?: Effect[];
}
export async function rehearse(plan: Simulation) {
  if (
    !plan.programs.length ||
    plan.programs.some((p) => p.agent !== plan.agent) ||
    plan.events?.some((e) => e.agent !== plan.agent) ||
    [
      ...(plan.scenario?.fields ?? []),
      ...(plan.scenario?.models ?? []),
      ...(plan.scenario?.outcomes ?? []),
      ...(plan.scenario?.adapters ?? []),
    ].some((e) => e.agent !== plan.agent)
  )
    throw Error('Mixed rehearsal');
  const report = await replay(plan.programs, plan.start, plan.days, plan.events, plan.scenario);
  if (
    report.outbound ||
    report.observations.some((o) => o.unverified || o.pipelines.some((p) => !p.count || p.count !== p.acknowledged)) ||
    !report.coverage.matched ||
    !report.actions
  )
    throw Error('Unproven replay');
  const effects: Effect[] = report.observations.flatMap((o) => [
    ...o.tasks.map((value) => ({ kind: 'write' as const, value })),
    ...o.projects.map((value) => ({ kind: 'write' as const, value })),
    ...o.pipelines.map((x) => ({ kind: 'cursor' as const, value: x.trace })),
    { kind: o.sent ? ('send' as const) : ('read' as const), value: report.receipt },
  ]);
  if (plan.effects) compareEffects(plan.effects, effects);
  const trace = hash([plan.agent, report.trace, report.coverage, effects]);
  if (plan.expected !== undefined && trace !== plan.expected) throw Error('Different observed effects');
  return {
    mode: 'synthetic',
    verified: !!plan.expected,
    sent: report.outbound,
    captured: report.observations.reduce((n, o) => n + o.sent, 0),
    trace,
    effects,
    coverage: report.coverage,
    cutover: false,
  };
}
export interface Ownership {
  agent: string;
  source: string;
  candidate: string;
  baseline: string;
  restored: string;
  withdrawals: string;
  latest: string;
  pending: number;
  uncertain: number;
}
// Independent miniature ledger. No production service, credential, endpoint or profile is opened.
export function ownershipTrial(p: Ownership) {
  if (
    !/^[a-z0-9-]{4,40}$/.test(p.agent) ||
    ![p.source, p.candidate, p.baseline, p.withdrawals].every(valid) ||
    p.source === p.candidate ||
    p.baseline !== p.restored ||
    p.latest !== p.withdrawals ||
    p.pending !== 0 ||
    p.uncertain !== 0
  )
    throw Error('Unreconciled recovery');
  // Only fixed synthetic labels reach disk, including when the caller supplies private identifiers.
  const dir = mkdtempSync(join(tmpdir(), 'ownership-'));
  const active = join(dir, 'active.db'),
    rollback = join(dir, 'rollback.db');
  const opened = new Set<DatabaseSync>();
  function open(path: string) {
    const db = new DatabaseSync(path);
    opened.add(db);
    return db;
  }
  function close(db: DatabaseSync) {
    db.close();
    opened.delete(db);
  }
  const write = (db: DatabaseSync, event: string, writer: string, epoch: number, agent = 'fixture') =>
    Number(
      db
        .prepare('insert or ignore into writes select agent,?,epoch from lease where agent=? and writer=? and epoch=? and frozen=0')
        .run(event, agent, writer, epoch).changes,
    );
  const requireOne = (v: number | bigint) => {
    if (Number(v) !== 1) throw Error('Lost lease');
  };
  function freeze(db: DatabaseSync, writer: string, epoch: number) {
    requireOne(db.prepare('update lease set frozen=1 where writer=? and epoch=? and frozen=0').run(writer, epoch).changes);
  }
  function transfer(db: DatabaseSync, from: string, to: string, epoch: number) {
    requireOne(
      db.prepare('update lease set writer=?,epoch=epoch+1,frozen=0 where writer=? and epoch=? and frozen=1').run(to, from, epoch).changes,
    );
  }
  const rows = (db: DatabaseSync) => db.prepare('select * from writes order by epoch').all();
  try {
    const source = open(active);
    source.exec(
      'create table lease(agent text primary key,writer text,epoch integer,frozen integer);' +
        'create table writes(agent text,occurrence text,epoch integer,primary key(agent,occurrence));' +
        "insert into lease values('fixture','source',1,0)",
    );
    requireOne(write(source, 'a', 'source', 1));
    freeze(source, 'source', 1);
    let rejected = Number(!write(source, 'b', 'source', 1));
    source.prepare('vacuum into ?').run(rollback);
    const candidate = open(active);
    transfer(candidate, 'source', 'candidate', 1);
    rejected +=
      Number(!write(source, 'b', 'source', 1)) +
      Number(!write(candidate, 'a', 'candidate', 2)) +
      Number(!write(candidate, 'b', 'candidate', 2, 'foreign'));
    requireOne(write(candidate, 'b', 'candidate', 2));
    close(candidate);
    const restarted = open(active);
    if (write(restarted, 'b', 'candidate', 2)) throw Error('Duplicate after restart');
    freeze(restarted, 'candidate', 2);
    const before = rows(restarted);
    if (before.length !== 2 || write(source, 'c', 'source', 1)) throw Error('Unfenced source');
    close(source);
    close(restarted);

    // Restore the frozen baseline, replay the missing occurrence and advance past both old epochs atomically.
    const restored = open(rollback);
    if (hash(rows(restored)) !== hash(before.slice(0, 1))) throw Error('Changed rollback baseline');
    restored.exec('begin immediate');
    const delta = before[1];
    requireOne(restored.prepare('insert into writes values(?,?,?)').run(delta.agent, delta.occurrence, delta.epoch).changes);
    if (hash(rows(restored)) !== hash(before)) throw Error('Incomplete recovery');
    requireOne(restored.prepare("update lease set epoch=3,frozen=0 where writer='source' and epoch=1 and frozen=1").run().changes);
    restored.exec('commit');
    close(restored);
    const resumed = open(rollback);
    rejected += Number(!write(resumed, 'c', 'candidate', 2));
    if (rejected !== 5 || write(resumed, 'c', 'source', 1) || write(resumed, 'b', 'source', 3)) throw Error('Writer collision');
    requireOne(write(resumed, 'c', 'source', 3));
    if (resumed.prepare('pragma integrity_check').get()?.integrity_check !== 'ok') throw Error('Invalid recovery');
    const ledger = rows(resumed).map((row) => ({ ...row, agent: p.agent }));
    return {
      simulated: true,
      rejected,
      restarts: 2,
      recovered: 1,
      finalWriter: 'source',
      cutover: false,
      receipt: hash([p, ledger]),
    };
  } finally {
    for (const db of opened) db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}
