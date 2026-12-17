import { minorSexualMatch } from '../safety.ts';
import { screenIdentity, saveIdentity } from './identity79.ts';
import { atomic, pin, verifyPlan, type Review } from './review710.ts';
import { digest } from './vault.ts';
import { valid } from './ledger78.ts';
import type { Host } from './programs.ts';
import { withdrawn } from './reasoning.ts';

interface Selection extends Review {
  original: string;
  revision: string;
  sections: number[];
  expires: number;
  previous?: string;
}
export function inspect(text: string) {
  const result = screenIdentity(text),
    lines = text.split(/\r\n|\n|\r/);
  const spans = result.paragraphs.map((p) => {
    const section = lines.slice(p.first, p.last + 1),
      match = minorSexualMatch(section.join('\n'));
    const review = match
      ? section.flatMap((line, i) =>
          [match.minor, match.sexual].some((token) => token && line.toLowerCase().includes(token.toLowerCase())) ? [p.first + i + 1] : [],
        )
      : [];
    return { fromLine: p.first + 1, toLine: p.last + 1, review, contextOnly: p.contextOnly, policyLanguage: p.policyLanguage };
  });
  return { ...result, spans, eligible: !result.blocked };
}
export function accept(h: Host, original: string, candidate: string, p: Selection, key: string, signature: string) {
  const receipt = verifyPlan(h, p, key, signature);
  if (
    !Number.isSafeInteger(p.expires) ||
    p.expires <= Date.now() ||
    p.original !== digest(original) ||
    p.revision !== digest(candidate) ||
    !valid(p.revision)
  )
    throw Error('Stale document review');
  const prior = inspect(original),
    next = inspect(candidate);
  if (next.blocked || prior.blocked) throw Error('Held identity requires separate review');
  return atomic(h, () => {
    const v = pin(h, p.profile, true);
    if (withdrawn(v, h.agent, [p.original, p.reviewer, receipt])) throw Error('Revoked approval');
    h.db.exec('create table if not exists identity_reviews(receipt text primary key,payload text)');
    h.db
      .prepare('insert into identity_reviews values(?,?)')
      .run(receipt, v.seal(JSON.stringify({ original, plan: p, key, signature }), receipt));
    const result = saveIdentity(h, candidate, { ...p, approved: true, review: { receipt, reviewer: p.reviewer, original: p.original } });
    return { ...result, receipt };
  });
}
