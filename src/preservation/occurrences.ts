import { type Program, validateProgram } from './programs.ts';
import { calendarNext } from './automation.ts';
import { digest } from './vault.ts';
const day = 86400000;
export interface Expected {
  agent: string;
  job: string;
  occurrence: string;
  at: number;
}
export type Signal = { agent: string; at: number; trigger: 'command' | 'tool' | 'owner-turn' | 'startup'; id?: string };
type Completion = { occurrence: string; finished: number };
export function expectedRuns(programs: Program[], start: number, end: number, events: Signal[] = [], completions: Completion[] = []) {
  if (!Array.isArray(completions) || completions.length > 2000000) throw Error('Invalid completion records');
  const finishes = new Map<string, number>();
  for (const { occurrence, finished } of completions) {
    if (finishes.has(occurrence) || !Number.isSafeInteger(finished) || finished < start || finished >= end)
      throw Error('Invalid completion record');
    finishes.set(occurrence, finished);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start || end - start > 367 * day)
    throw Error('Observation window');
  if (
    events.length > 10000 ||
    events.some(
      (e) =>
        !Number.isSafeInteger(e.at) ||
        e.at < start ||
        e.at >= end ||
        (['command', 'tool'].includes(e.trigger) && !e.id) ||
        !['command', 'tool', 'owner-turn', 'startup'].includes(e.trigger) ||
        !programs.some((p) => p.agent === e.agent && p.trigger === e.trigger && (!e.id || p.id === e.id)),
    )
  )
    throw Error('Unbound event');
  const sorted = [...events].sort((a, b) => a.at - b.at);
  const out: Expected[] = [],
    seen = new Set<string>();
  for (const p of programs) {
    validateProgram(p.agent, p);
    const id = p.agent + '/' + p.source;
    if (seen.has(id)) throw Error('Duplicate schedule');
    seen.add(id);
    if (p.trigger && p.trigger !== 'timer') {
      let eligible = p.due,
        lastDay = -1,
        runs = 0;
      for (const e of sorted) {
        if (e.agent !== p.agent || e.trigger !== p.trigger || (e.id && e.id !== p.id) || e.at < eligible || e.at >= p.until) continue;
        const current = Math.floor(e.at / day);
        if (current !== lastDay) {
          lastDay = current;
          runs = 0;
        }
        if (runs >= p.limit) continue;
        if (out.length >= 2000000) throw Error('Split observation period');
        runs++;
        eligible = e.at + 180000;
        out.push({ agent: p.agent, job: p.source, at: e.at, occurrence: digest(JSON.stringify([p.agent, p.source, p.version, e.at])) });
      }
      continue;
    }
    const step = (p.minutes ?? 0) * 60000;
    let due = p.due;
    if (due < start) {
      // Overdue completion timers wait a full interval from resume. Phase timers retain their original alignment.
      if (p.intervalFrom === 'completion') due = start + step;
      else if (step) due += Math.ceil((start - due) / step) * step;
      else due = p.calendar ? calendarNext(p.calendar, start - 1) : Infinity;
    }
    while (due < Math.min(end, p.until)) {
      if (out.length >= 2000000) throw Error('Split observation period');
      const occurrence = digest(JSON.stringify([p.agent, p.source, p.version, due]));
      out.push({ agent: p.agent, job: p.source, at: due, occurrence });
      // A completion may affect the next deadline only. Never shift the current observation.
      const finished = finishes.get(occurrence);
      if (finished !== undefined) {
        if (p.intervalFrom !== 'completion' || finished < due) throw Error('Unexpected completion record');
        finishes.delete(occurrence);
      }
      const next = step ? (finished ?? due) + step : p.calendar ? calendarNext(p.calendar, due) : Infinity;
      if (!(next > due)) throw Error('Nonadvancing calendar');
      due = next;
    }
  }
  if (finishes.size) throw Error('Unbound completion record');
  return out.sort((a, b) => a.at - b.at || a.occurrence.localeCompare(b.occurrence));
}
export function checkRuns(expected: Expected[], actual: Expected[], tolerance: number) {
  if (!Number.isSafeInteger(tolerance) || tolerance < 0 || tolerance > 60000) throw Error('Invalid tolerance');
  const pending = new Map(expected.map((x) => [x.occurrence, x])),
    seen = new Set<string>();
  if (pending.size !== expected.length) throw Error('Ambiguous occurrence');
  let duplicates = 0,
    unexpected = 0,
    late = 0;
  for (const e of actual) {
    if (seen.has(e.occurrence)) {
      duplicates++;
      continue;
    }
    seen.add(e.occurrence);
    const want = pending.get(e.occurrence);
    if (!want || want.agent !== e.agent || want.job !== e.job) {
      unexpected++;
      continue;
    }
    if (!Number.isSafeInteger(e.at) || e.at < want.at || e.at - want.at > tolerance) late++;
    pending.delete(e.occurrence);
  }
  return {
    matched: !(pending.size || duplicates || unexpected || late),
    missing: pending.size,
    duplicates,
    unexpected,
    late,
    expected: expected.length,
    actual: actual.length,
  };
}
