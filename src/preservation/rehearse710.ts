import { compareBehavior } from './behavior79.ts';
import { checkDials } from './studio.ts';
import { validatePersona } from '../persona.ts';
import { TRAITS } from '../traits.ts';
import { replay, simulate } from './qualification.ts';
import { type Program } from './programs.ts';
import { fingerprint as hash } from './ledger78.ts';
export const scenarios = ['identity', 'personality', 'recall', 'uncertainty', 'isolation', 'workflow'] as const;
interface Plan {
  agent: string;
  profile: string;
  channels: string[];
  items: Parameters<typeof compareBehavior>[2];
  persona: unknown;
  programs: Program[];
  start: number;
  days: number;
}
export async function qualify(p: Plan) {
  if (
    !p.agent ||
    !Array.isArray(p.channels) ||
    !p.channels.length ||
    p.channels.length > 32 ||
    new Set(p.channels).size !== p.channels.length ||
    p.channels.some((s) => !/^(web|voice|discord|signal|telegram|plugin-[a-z0-9-]+)$/.test(s)) ||
    !Array.isArray(p.items) ||
    p.items.length !== p.channels.length * scenarios.length
  )
    throw Error('Incomplete coverage');
  const behavior = compareBehavior(p.agent, p.profile, p.items);
  for (const ch of p.channels)
    for (const scenario of scenarios)
      if (!p.items.some((i) => i.channel === ch && i.scenario === scenario && i.forbidden.length)) throw Error('Missing comparison');
  const sheet = validatePersona(p.persona);
  const dials = checkDials(sheet).length;
  if (
    !Number.isSafeInteger(p.start) ||
    p.start <= 0 ||
    !Number.isInteger(p.days) ||
    p.days < 1 ||
    p.days > 7 ||
    !Array.isArray(p.programs) ||
    p.programs.length > 256 ||
    p.programs.some((x) => x.agent !== p.agent)
  )
    throw Error('Foreign or unbounded schedule');
  const timing = await clockTrial(p.programs, p.start, p.days);
  return {
    agent: p.agent,
    profile: p.profile,
    behavior,
    dials,
    timing,
    passed: behavior.passed && dials === TRAITS.length && timing.matched && timing.unexercised === 0,
    moveAuthorized: false,
    liveEffects: false,
  };
}
// Separate batches respect the existing replay bound. No user scripts, plugin code, or transport is invoked.
export async function clockTrial(programs: Program[], start: number, days: number) {
  const groups: Program[][] = [];
  let size = 0,
    total = 0,
    unexercised = 0;
  if (programs.length) {
    if (programs.length > 256 || days > 7 || programs.some((p) => p.trigger && p.trigger !== 'timer')) throw Error('Timer workloads only');
    const workloads = simulate(programs, start, days);
    for (const [i, p] of programs.entries()) {
      const n = workloads[i].runs;
      if (!n) unexercised++;
      if (n > 20000) throw Error('Oversized workload');
      if (!groups.length || size + n > 20000) {
        groups.push([]);
        size = 0;
      }
      // Keep the schedule and identity only. Runtime authority and side effects stay out of the rehearsal.
      groups.at(-1)!.push({
        agent: p.agent,
        id: p.id,
        version: p.version,
        source: p.source,
        minutes: p.minutes,
        calendar: p.calendar,
        intervalFrom: p.intervalFrom,
        due: p.due,
        until: p.until,
        limit: p.limit,
        action: 'monitor',
        body: 'Offline timing observation',
      });
      size += n;
      total += n;
    }
  }
  const traces: string[] = [];
  let executed = 0,
    matched = true;
  for (const group of groups) {
    const result = await replay(group, start, days);
    matched &&= result.outbound === 0 && result.coverage.matched && result.observations.every((o) => o.unverified === 0);
    traces.push(result.trace);
    executed += result.actions;
  }
  return {
    scheduled: total,
    unexercised,
    executed,
    batches: groups.length,
    trace: hash(traces),
    matched: matched && total === executed,
    exercised: total > 0,
  };
}
