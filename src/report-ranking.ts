import { speakerClaim } from './speaker-claims.ts';

export interface Report {
  date: string;
  report: string;
  hits: number;
  correction: boolean;
  kind: 'fact' | 'event' | 'plan';
  slot?: string;
  closes?: string;
}

function action(s: string) {
  return s.toLowerCase().replace(/^(?:the |my )/, '').replace(/^([a-z]{4,})ing\b/, '$1');
}

/** Match a resolution only to the same action and object. Neither proves a tool ran. */
export function classify(text: string): Pick<Report, 'kind' | 'slot' | 'closes'> {
  const body = text.replace(/^(?:correction|actually|update)[,: ]+/i, '');
  const plan = /^(?:i|we)(?:['’]ll| will| plan to| promised to| need to) (.+)$/i.exec(body);
  if (plan && !/^(?:not|never)\b/i.test(plan[1])) return { kind: 'plan', slot: action(plan[1]) };
  const done = /^(?:i|we) (?:finished|completed|cancelled|canceled|stopped|decided against) (.+)$/i.exec(body);
  if (done) return { kind: 'event', closes: action(done[1]) };
  const claim = speakerClaim(text);
  if (claim && !claim.target && !/^(?:bought|got|adopted)$/.test(claim.topic)) {
    return { kind: 'fact', slot: claim.single ? claim.topic : undefined };
  }
  return { kind: 'event' };
}

/** Input is chronological, already permission checked and scoped to one direct owner. */
export function rankReports(rows: Report[], resume: boolean) {
  const facts = new Set<string>();
  const plans = new Set<string>();
  const active = rows.slice().reverse().filter(r => {
    if (r.closes) plans.add(r.closes);
    if (!r.slot) return true;
    const seen = r.kind === 'plan' ? plans : facts;
    if (seen.has(r.slot)) return false;
    seen.add(r.slot);
    return true;
  });
  if (resume) {
    const open = active.filter(r => r.kind === 'plan');
    return open.length === 1 ? open : [];
  }
  const ranked = active.filter(r => r.hits).sort((a, b) =>
    b.hits - a.hits || Number(b.correction) - Number(a.correction));
  const best = ranked[0]?.hits;
  const relevant = ranked.filter(r => r.hits === best || r.correction || r.hits >= 2);
  const chosen = new Set<Report>();
  const correction = relevant.find(r => r.correction);
  if (correction) chosen.add(correction);
  for (const r of relevant) {
    if (![...chosen].some(p => p.kind === r.kind)) chosen.add(r);
  }
  for (const r of relevant) {
    if (chosen.size === 3) break;
    chosen.add(r);
  }
  return rows.filter(r => chosen.has(r));
}
