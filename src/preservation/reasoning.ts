import type { DatabaseSync } from 'node:sqlite';
import type { PrivateRecord } from './records.ts';
import type { Vault } from '../vault.ts';

export function bindReviewStore(db: DatabaseSync, agent: string, vault: Vault) {
  if (!/^[a-z0-9-]{4,40}$/.test(agent)) throw Error('Invalid agent');
  db.exec('CREATE TABLE IF NOT EXISTS private_review_owner(slot INTEGER PRIMARY KEY CHECK(slot=1),proof TEXT NOT NULL)');
  const key = 'review-owner:' + agent;
  const proof = db.prepare('SELECT proof FROM private_review_owner WHERE slot=1').get();
  if (proof) {
    if (vault.unseal(String(proof.proof), key) !== agent) throw Error('Wrong review store');
  } else db.prepare('INSERT INTO private_review_owner VALUES(1,?)').run(vault.seal(agent, key));
}

const day = 86400000;
const life: Record<string, number> = {
  mood: 1,
  appraisal: 7,
  motivation: 30,
  intention: 30,
  'open-loop': 30,
  curiosity: 14,
  prediction: 14,
  novelty: 7,
  observation: 7,
  hypothesis: 90,
  belief: 180,
  trust: 90,
};
export function deadline(kind: string | undefined, when: string, expiry: number) {
  const days = kind && Object.hasOwn(life, kind) ? life[kind] : 0;
  if (!days) return expiry;
  const start = Date.parse(when);
  return Number.isFinite(start) ? Math.min(expiry, start + days * day) : 0;
}

// Materialize the earliest withdrawal or expiry across linked evidence, including cycles.
export function deadlines(rows: PrivateRecord[]) {
  const until = new Map<string, number>(),
    children = new Map<string, string[]>(),
    keys = new Map<string, string[]>(),
    work: string[] = [];
  for (const r of rows) {
    if (until.has(r.id)) throw Error('Duplicate record');
    until.set(r.id, deadline(r.interpretation, r.when, r.expires ? Date.parse(r.expires) || 0 : Number.MAX_SAFE_INTEGER));
    if (r.recordKey) {
      const list = keys.get(r.recordKey) ?? [];
      list.push(r.id);
      keys.set(r.recordKey, list);
    }
    for (const k of r.evidence ?? []) {
      const list = children.get(k) ?? [];
      list.push(r.id);
      children.set(k, list);
    }
  }
  for (const r of rows) {
    if (r.supersedes) until.set(r.supersedes, 0);
    if (r.recordKey && (keys.get(r.recordKey)?.length ?? 0) > 1) until.set(r.id, 0);
  }
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const [id, n] of until) if (n < Number.MAX_SAFE_INTEGER) work.push(id);
  for (let i = 0; i < work.length; i++) {
    const id = work[i],
      key = byId.get(id)?.recordKey;

    const bound = until.get(id)!;
    for (const child of [...(children.get(id) ?? []), ...(key ? (children.get(key) ?? []) : [])])
      if (bound < until.get(child)!) {
        until.set(child, bound);
        work.push(child);
      }
  }
  return until;
}

type Controls = Partial<Record<'warmth' | 'depth' | 'curiosity' | 'initiative', number>>;
type Item = {
  kind: string;
  summary: string;
  subject?: string;
  when: string;
  expiry: number;
  confidence?: number;
  counterevidence?: boolean;
  speaker?: string;
  evidenceCount?: number;
  role?: string;
};
const words = (s: string) =>
  new Set(
    s
      .normalize('NFKC')
      .toLowerCase()
      .match(/[\p{L}\p{N}]{3,}/gu) ?? [],
  );
export const sensitiveQuestion = (s: string) =>
  /\b(?:medical|medication|prescription|dose|dosage|diagnos\w*|symptoms?|treatment|suicid\w*|emergency|legal|lawsuit|invest\w*|financial|password|private key|banking)\b/i.test(
    s,
  );
export function selectHistory(items: Item[], cue: string, now: number, controls: Controls = {}) {
  if (sensitiveQuestion(cue)) return [];
  const exact = (s: string) => s.normalize('NFKC').trim().toLowerCase();
  const query = words(cue),
    timeline = /\b(?:timeline|history|when|before|after|changed|sequence|first|then)\b/i.test(cue);
  const scored = [];
  for (const item of items) {
    const { kind, summary, when, expiry, confidence, counterevidence, subject, speaker, evidenceCount } = item;
    if (!(now < deadline(kind, when, expiry))) continue;
    const age = (now - Date.parse(when)) / day;
    if (age < 0) continue;
    const overlap = [...words(summary)].filter((w) => query.has(w)).length;
    const base = kind === 'foundation' ? 100 : !subject && ['self', 'feeling'].includes(kind) ? 0.5 : 0;
    if (!base && !overlap) continue;
    if (kind === 'hypothetical' && !/\b(?:imagine|fiction\w*|hypothetical\w*|suppose|what if|counterfactual)\b/i.test(cue)) continue;
    const dial = ['interest', 'curiosity', 'novelty'].includes(kind)
      ? controls.curiosity
      : ['intention', 'open-loop', 'motivation'].includes(kind)
        ? controls.initiative
        : ['appraisal', 'mood', 'feeling'].includes(kind)
          ? controls.depth
          : ['relationship', 'trust', 'repair'].includes(kind)
            ? controls.warmth
            : 5;
    const limit = counterevidence ? 0.25 : ['prediction', 'hypothesis', 'belief', 'trust', 'opinion'].includes(kind) ? 0.65 : 1;
    const certainty = confidence === undefined && !counterevidence ? undefined : Math.max(0, Math.min(limit, confidence ?? limit));
    const influence = kind === 'mood' ? Math.round(100 * 2 ** (-age * 4)) / 100 : undefined;
    const score =
      base +
      overlap +
      (overlap && exact(summary) === exact(cue) ? 1 : 0) +
      Math.max(-0.25, Math.min(0.25, ((dial ?? 5) - 5) / 20)) +
      (certainty ?? 0.5) / 4 +
      (influence ?? 0) / 4;
    const role = item.role ?? (speaker ? 'reported' : ['observation', 'observed'].includes(kind) ? 'observed' : 'historical');
    scored.push({
      score,
      time: Date.parse(when) || 0,
      value: { kind, summary, when, subject, speaker, role, evidenceCount, confidence: certainty, counterevidence, influence },
    });
  }
  const chosen = scored.sort((a, b) => b.score - a.score || b.time - a.time).slice(0, 5);
  if (timeline) chosen.sort((a, b) => a.time - b.time);
  return chosen.map((r) => r.value);
}

import { createHash } from 'node:crypto';
const withdrawalKey = (agent: string, ref: string) =>
  'withdraw-' +
  createHash('sha256')
    .update(JSON.stringify([agent, ref]))
    .digest('hex');
export function withdraw(v: Vault, agent: string, ref: string) {
  if (typeof ref !== 'string' || !ref || ref.length > 1024) throw Error('Invalid reference');
  v.set(withdrawalKey(agent, ref), 'withdrawn');
}
export function withdrawn(v: Vault, agent: string, refs: string[]) {
  return v.get('restore-pending') === 'true' || refs.some((ref) => v.has(withdrawalKey(agent, ref)));
}
export function ancestry(rows: PrivateRecord[]) {
  const byKey = new Map<string, PrivateRecord>();
  for (const row of rows) {
    byKey.set(row.id, row);
    if (row.recordKey) byKey.set(row.recordKey, row);
  }
  return (row: PrivateRecord) => {
    const keys = new Set<string>([row.id]);
    for (const k of keys) {
      if (keys.size > 4096) throw Error('Split the evidence batch');
      const r = byKey.get(k);
      if (r?.recordKey) keys.add(r.recordKey);
      for (const parent of r?.evidence ?? []) keys.add(parent);
    }
    return [...keys];
  };
}
