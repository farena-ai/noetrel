import type { Inventory } from './qualification.ts';
import type { Expected } from './occurrences.ts';
import { fingerprint as hash, valid } from './ledger78.ts';
import { compareEffects, type Effect } from './effect-contract.ts';
import { calendarNext } from './automation.ts';

export interface ExternalCase {
  agent: string;
  job: string;
  writer: string;
  scope: string;
  revision: string;
  version: number;
  due: number;
  until: number;
  minutes?: number;
  calendar?: { expr: string; zone: string };
  expected: Effect[];
  captured: Effect[];
  sent: number;
}
export function externalRuns(
  p: ExternalCase,
  j: Inventory['jobs'][number],
  grant: { agent: string; writer: string; scope: string; fallback: 'hold' },
  start: number,
  end: number,
) {
  if (
    p.agent !== grant.agent ||
    p.job !== j.id ||
    p.revision !== j.revision ||
    grant.fallback !== 'hold' ||
    grant.writer !== p.writer ||
    grant.scope !== p.scope ||
    ![p.writer, p.scope, j.id, j.revision].every(valid) ||
    p.sent !== 0 ||
    ![p.version, p.due, p.until, start, end].every(Number.isSafeInteger) ||
    p.version < 1 ||
    p.due <= 0 ||
    p.until <= p.due ||
    end <= start ||
    end - start > 367 * 86400000
  )
    throw Error('Invalid external grant');
  const schedule = j.schedule;
  if (
    !schedule ||
    schedule.minutes !== p.minutes ||
    schedule.expr !== p.calendar?.expr ||
    !!p.calendar === !!p.minutes ||
    (p.minutes !== undefined && (!Number.isSafeInteger(p.minutes) || p.minutes < 1 || p.minutes > 525600)) ||
    (p.calendar &&
      ((schedule.tz ?? schedule.timezone ?? p.calendar.zone) !== p.calendar.zone || calendarNext(p.calendar, p.due - 60000) !== p.due))
  )
    throw Error('External cadence changed');
  compareEffects(p.expected, p.captured);
  const result: Expected[] = [];
  const interval = (p.minutes ?? 0) * 60000;
  let at = p.due;
  if (at < start) at = p.calendar ? calendarNext(p.calendar, start - 1) : at + Math.ceil((start - at) / interval) * interval;
  while (at < Math.min(end, p.until)) {
    if (result.length >= 600000) throw Error('Split window');
    result.push({ agent: p.agent, job: p.job, at, occurrence: hash([p.agent, p.job, p.version, at]) });
    const next = p.calendar ? calendarNext(p.calendar, at) : at + interval;
    if (next <= at) throw Error('Invalid clock');
    at = next;
  }
  return result;
}
