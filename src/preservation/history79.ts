import type { Decision, Queue } from './recovery.ts';
import { fingerprint as hash, valid } from './ledger78.ts';
import { permitted } from './catalog.ts';
import { sensitiveQuestion } from './reasoning.ts';
type Row = Queue['items'][number];
interface Base {
  agent: string;
  profile: string;
  subject: string;
  source: string;
}
interface Event extends Base {
  ref: string;
  revision: string;
  event: string;
  actor: string;
  at: number;
  text: string;
  session: string;
  role: string;
  scope: string;
}
interface Session extends Base {
  session: string;
  workspace: string;
}
interface Author extends Base {
  actor: string;
  first: number;
  last: number;
  approved: boolean;
}
export interface Bundle {
  agent: string;
  profile: string;
  fingerprint: string;
  events: Event[];
  sessions: Session[];
  bindings: Author[];
}
const label = (v: string) => typeof v === 'string' && !!v.trim() && v === v.trim() && v.length <= 500 && !/[\x00-\x1f]/.test(v);
const live = (x: Row, now: number) =>
  x.active === true &&
  !x.aggregate &&
  !x.critical &&
  !x.opposition &&
  x.when > 0 &&
  x.when <= now &&
  (x.until ?? Infinity) > now &&
  valid(x.revision) &&
  !!x.assertion &&
  permitted(x.assertion.text) &&
  !sensitiveQuestion(x.assertion.text) &&
  x.assertion.text.length <= 2000;
function index<T>(items: T[], key: (row: T) => string) {
  const byKey = new Map<string, T[]>();
  for (const row of items) {
    const k = key(row);
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k)!.push(row);
  }
  return byKey;
}
// The operator pins the whole bundle. Guesses based on similar words, display names or nearby timestamps never count.
export function reconstruct(q: Queue, b: Bundle, now = Date.now()) {
  if (q.agent !== b.agent || !valid(q.profileKey) || b.profile !== q.profileKey || b.fingerprint !== q.fingerprint)
    throw Error('Foreign reconstruction');
  for (const group of [b.events, b.sessions, b.bindings]) {
    if (
      !Array.isArray(group) ||
      group.length > 250000 ||
      group.some((r) => r.agent !== q.agent || r.profile !== q.profileKey || !valid(r.subject) || !valid(r.source))
    )
      throw Error('Unbound evidence');
  }
  const events = index(b.events, (x) => x.event),
    sessions = index(b.sessions, (x) => x.session),
    bindings = index(b.bindings, (x) => x.actor);
  const choices: { ref: string; proof: string; recovered: string }[] = [];
  const items = q.items.map((x) => {
    if (
      !live(x, now) ||
      !['context', 'binding'].includes(x.reason) ||
      !x.warnings.length ||
      !q.directory.includes(x.subject) ||
      x.warnings.some((w) => !['missing session', 'missing workspace', 'unverified author'].includes(w))
    )
      return x;
    const task = x.scope === 'task_private';
    if (!task && !['owner', 'owner_private', 'owner_relationship'].includes(x.scope)) return x;
    const a = x.assertion!;
    if (!a.eventKeys.length || new Set(a.eventKeys).size !== a.eventKeys.length) return x;
    const receipts: string[] = [];
    let context = '',
      session = '';
    for (const id of a.eventKeys) {
      const candidates = events.get(id);
      if (!valid(id) || candidates?.length !== 1) return x;
      const e = candidates[0];
      if (
        e.subject !== x.subject ||
        e.ref !== x.ref ||
        e.revision !== x.revision ||
        e.scope !== x.scope ||
        e.text !== a.text ||
        e.role !== 'user' ||
        !valid(e.actor) ||
        !Number.isSafeInteger(e.at) ||
        e.at <= 0 ||
        e.at > x.when
      )
        return x;
      const owners = bindings.get(e.actor)?.filter((k) => k.first <= e.at && k.last > e.at);
      if (owners?.length !== 1) return x;
      const owner = owners[0];
      if (
        owner.approved !== true ||
        owner.subject !== e.subject ||
        !Number.isSafeInteger(owner.first) ||
        !Number.isSafeInteger(owner.last) ||
        owner.source === e.source
      )
        return x;
      if (task) {
        const candidates = sessions.get(e.session);
        if (candidates?.length !== 1 || !label(e.session)) return x;
        const s = candidates[0];
        if (
          !label(s.workspace) ||
          s.subject !== e.subject ||
          s.source === e.source ||
          (x.context && s.workspace !== x.context) ||
          (session && session !== s.session)
        )
          return x;
        context = s.workspace;
        session = s.session;
        receipts.push(hash(s));
      }
      receipts.push(hash([e, owner]));
    }
    const proof = hash([q.profileKey, q.fingerprint, x.ref, x.revision, receipts]);
    choices.push({ ref: x.ref, proof, recovered: task ? 'workspace and author' : 'author' });
    return {
      ...x,
      reason: 'linked',
      claim: a.text,
      ...(task ? { context } : {}),
      warnings: ['reconstructed from reviewed sources'],
      reconstruction: proof,
    };
  });
  const counts: Record<string, number> = {};
  for (const x of items) counts[x.reason] = (counts[x.reason] ?? 0) + 1;
  return { queue: { ...q, items, counts, fingerprint: hash([q.agent, q.profileKey, q.fingerprint, choices]) }, choices };
}
type Scale = 'fraction' | 'percent' | 'unknown';
export function calibrated(x: Row, scale: Scale) {
  const n = x.assertion?.confidence;
  if (!['fraction', 'percent', 'unknown'].includes(scale)) throw Error('Invalid scale');
  if (n === undefined || scale === 'unknown') return undefined;
  const max = scale === 'percent' ? 100 : 1;
  if (!Number.isFinite(n) || n < 0 || n > max) throw Error('Out-of-range confidence');
  return n / max;
}
export function reportDecision(q: Queue, ref: string, at: number, scale: Scale): Decision {
  const x = q.items.find((r) => r.ref === ref);
  if (
    !x ||
    !valid(q.profileKey) ||
    !Number.isSafeInteger(at) ||
    at > Date.now() ||
    !live(x, at) ||
    !q.directory.includes(x.subject) ||
    !['unresolved', 'candidate', 'linked'].includes(x.reason) ||
    !['owner_private', 'owner_relationship', 'owner'].includes(x.scope) ||
    x.warnings.some((w) => !['no citation', 'no events', 'reconstructed from reviewed sources'].includes(w)) ||
    x.assertion!.text.length > 480
  )
    throw Error('Evidence must stay sealed');
  const score = calibrated(x, scale);
  return {
    agent: q.agent,
    fingerprint: q.fingerprint,
    ref,
    at,
    action: 'report',
    scale,
    proof: hash([q.agent, q.profileKey, q.fingerprint, x, at, scale, score]),
  };
}
