import type { Queue } from './recovery.ts';
import { fingerprint, valid } from './ledger78.ts';
import { permitted } from './catalog.ts';

// This is a sealed operator projection. It never creates a conversation memory.
export function sourceClaims(q: Queue, now = Date.now()) {
  if (!valid(q.profileKey)) throw Error('Installation scope required');
  const counts = new Map<string, number>();
  const rows = q.items.map((x) => {
    const a = x.assertion,
      base = {
        ref: x.ref,
        revision: fingerprint(x),
        profile: q.profileKey,
        agent: q.agent,
        subject: x.subject,
        scope: x.scope,
        reason: x.reason,
        uses: x.uses,
        when: x.when,
      };
    if (
      !a ||
      x.active === false ||
      ['excluded', 'withdrawn', 'identity', 'invalid', 'scope'].includes(x.reason) ||
      now >= (x.until ?? Infinity) ||
      !permitted(a.text)
    )
      return { base };
    const match = fingerprint([
      q.profileKey,
      q.agent,
      x.subject,
      x.scope,
      x.context,
      x.speaker,
      a.text.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' '),
    ]);
    counts.set(match, 1 + (counts.get(match) ?? 0));
    return { base, a, match };
  });
  return rows.map(({ base, a, match }) => ({
    ...base,
    ...a,
    related: match ? (counts.get(match) ?? 1) - 1 : 0,
    evidence: !a ? 'sealed' : a.eventKeys.length ? 'event references' : 'assertion only',
  }));
}
