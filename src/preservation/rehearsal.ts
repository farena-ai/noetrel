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
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'create table lease(agent text primary key,writer text,epoch integer,frozen integer);create table writes(agent text,occurrence text,epoch integer,primary key(agent,occurrence))',
    );
    db.prepare('insert into lease values(?,?,1,0)').run(p.agent, p.source);
    const write = db.prepare(
      'insert or ignore into writes select agent,?,epoch from lease where agent=? and writer=? and epoch=? and frozen=0',
    );
    const set = db.prepare('update lease set writer=?,epoch=epoch+1,frozen=0 where agent=? and writer=? and epoch=? and frozen=1');
    const freeze = db.prepare('update lease set frozen=1 where agent=? and epoch=? and writer=?');
    const attempt = (s: string, w: string, n: number, agent = p.agent) => Number(write.run(s, agent, w, n).changes);
    const requireOne = (v: number | bigint) => {
      if (Number(v) !== 1) throw Error('Lost lease');
    };
    requireOne(attempt('a', p.source, 1));
    requireOne(freeze.run(p.agent, 1, p.source).changes);
    let rejected = Number(!attempt('b', p.source, 1));
    requireOne(set.run(p.candidate, p.agent, p.source, 1).changes);
    rejected +=
      Number(!attempt('b', p.source, 1)) +
      Number(!attempt('a', p.candidate, 2)) +
      Number(!attempt('b', p.candidate, 2, p.agent + '-other'));
    requireOne(attempt('b', p.candidate, 2));
    requireOne(freeze.run(p.agent, 2, p.candidate).changes);
    requireOne(set.run(p.source, p.agent, p.candidate, 2).changes);
    rejected += Number(!attempt('c', p.candidate, 2));
    requireOne(attempt('c', p.source, 3));
    if (rejected !== 5) throw Error('Writer collision');
    return {
      simulated: true,
      rejected,
      finalWriter: 'source',
      cutover: false,
      receipt: hash([p, db.prepare('select * from writes order by epoch').all()]),
    };
  } finally {
    db.close();
  }
}
