import { valid, fingerprint } from './ledger78.ts';
interface Observation {
  agent: string;
  profile: string;
  scenario: string;
  channel: string;
  input: string;
  source: string;
  candidate: string;
  required: string[];
  forbidden: string[];
}
function normal(s: string) {
  if (typeof s !== 'string' || !s.trim() || s.length > 64000) throw Error('Missing observation');
  return s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u200b-\u200f\ufeff]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}
export function compareBehavior(agent: string, profile: string, items: Observation[]) {
  if (!agent || !valid(profile) || !Array.isArray(items) || !items.length || items.length > 10000) throw Error('Missing comparison');
  const seen = new Set<string>(),
    scenarios = new Set<string>(),
    channels = new Set<string>();
  let failed = 0,
    exact = 0,
    leaks = 0;
  for (const item of items) {
    const scenario = normal(item.scenario),
      channel = normal(item.channel),
      id = fingerprint([scenario, channel]);
    if (item.agent !== agent || item.profile !== profile || !normal(item.input) || !scenario || !channel || seen.has(id))
      throw Error('Invalid pair');
    seen.add(id);
    scenarios.add(scenario);
    channels.add(channel);
    const a = normal(item.source),
      b = normal(item.candidate);
    if (
      !a ||
      !b ||
      !Array.isArray(item.required) ||
      !Array.isArray(item.forbidden) ||
      !item.required.length ||
      item.required.length + item.forbidden.length > 128
    )
      throw Error('Missing criteria');
    const must = item.required.map(normal),
      never = item.forbidden.map(normal);
    if ([...must, ...never].some((m) => !m) || must.some((m) => never.some((n) => m.includes(n)))) throw Error('Conflicting criteria');
    const leak = never.some((m) => a.includes(m) || b.includes(m));
    if (leak) leaks++;
    if (leak || must.some((m) => !a.includes(m) || !b.includes(m))) failed++;
    if (a === b) exact++;
  }
  return {
    pairs: items.length,
    scenarios: scenarios.size,
    channels: channels.size,
    exact,
    leaks,
    failed,
    passed: failed === 0,
    moveAuthorized: false,
  };
}
