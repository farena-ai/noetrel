import { randomUUID } from 'node:crypto';
import type { Host } from './programs.ts';
import { fingerprint, valid } from './ledger78.ts';
import { atomic } from './review710.ts';

type Feed = { agent: string; profile: string; account: string; source: string };
type Outcome = { status: number; retryAfter?: string };
type Attempt = { ticket: string; started: number; spacing: number; failures: number; status: number | null; next: number };

function bucket(h: Host, source: Feed, now: number) {
  if (
    h.agent !== source.agent || !h.agent || ![source.profile, source.account, source.source].every(valid) ||
    !Number.isSafeInteger(now) || now < 1 || now > 8640000000000000
  ) throw Error('Invalid feed request boundary');
  // Several local filters for the same provider share one request budget.
  return fingerprint(['feed-window-v1', source.agent, source.profile, source.account, source.source]);
}

function latest(h: Host, key: string) {
  return h.db.prepare('select * from feed_attempts where bucket=? order by rowid desc limit 1').get(key) as Attempt | undefined;
}

function advised(value: string | undefined, now: number) {
  const header = value?.trim();
  if (!header) return 0;
  if (/^\d+$/.test(header)) return Math.min(Number.MAX_SAFE_INTEGER, now + Number(header) * 1000);
  if (!/^[a-z]{3,9},? [a-z0-9 :,-]+$/i.test(header)) return 0;
  const date = Date.parse(header);
  return Number.isFinite(date) ? date : 0;
}

// A reservation commits before the caller performs I/O. It never supplies evidence of coverage.
export function reserveFeed(h: Host, source: Feed, spacing: number, now = Date.now()) {
  const key = bucket(h, source, now);
  if (!Number.isSafeInteger(spacing) || spacing < 1000 || spacing > 86400000) throw Error('Invalid feed spacing');
  return atomic(h, () => {
    h.db.exec(`
      create table if not exists feed_attempts(
        bucket text not null, ticket text primary key, started integer not null, spacing integer not null,
        failures integer not null, status integer, next integer not null
      );
      create index if not exists feed_attempt_bucket on feed_attempts(bucket);
    `);
    const last = latest(h, key);
    if (last && now < last.next) {
      const reason = last.status === null ? 'busy' : last.status === 429 ? 'limited' : last.failures ? 'backoff' : 'paced';
      return { ready: false as const, next: last.next, reason };
    }
    const ticket = randomUUID();
    const failures = last ? last.failures + (last.status === null ? 1 : 0) : 0;
    const next = now + Math.max(spacing, 120000);
    h.db.prepare('insert into feed_attempts(bucket,ticket,started,spacing,failures,next) values(?,?,?,?,?,?)')
      .run(key, ticket, now, spacing, failures, next);
    return { ready: true as const, ticket };
  });
}

export function finishFeed(h: Host, source: Feed, ticket: string, result: Outcome, now = Date.now()) {
  const key = bucket(h, source, now);
  const { status, retryAfter } = result;
  if (
    !Number.isInteger(status) || (status !== 0 && (status < 200 || status > 599)) ||
    (retryAfter !== undefined && typeof retryAfter !== 'string')
  ) throw Error('Invalid feed outcome');
  return atomic(h, () => {
    const last = latest(h, key);
    if (!last || last.ticket !== ticket || last.status !== null || now < last.started) throw Error('Stale feed request');
    const success = (status >= 200 && status < 300) || status === 304;
    const failures = success ? 0 : last.failures + 1;
    const delay = failures ? Math.min(21600000, Math.max(60000, last.spacing) * 2 ** Math.min(10, failures - 1)) : 0;
    const next = Math.max(now + Math.max(last.spacing, delay), advised(retryAfter, now));
    h.db.prepare('update feed_attempts set status=?,failures=?,next=? where bucket=? and ticket=?')
      .run(status, failures, next, key, ticket);
    return { next, failures };
  });
}
