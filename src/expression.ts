import type { Persona } from './persona.ts';
import type { InnerState } from './inner.ts';
import { TRAIT_IDS, clampTrait } from './traits.ts';
import { zonedParts } from './planner.ts';
import { attributableClauses } from './attunement.ts';

export const EXPRESSION = [
  { id: 'profanity', low: 'clean language', high: 'uncensored swearing when welcome' },
  { id: 'sarcasm', low: 'literal', high: 'dry irony' },
  { id: 'sass', low: 'understated', high: 'cheeky comebacks' },
  { id: 'agreeable', low: 'challenge assumptions', high: 'find common ground without false agreement' },
  { id: 'dark', low: 'light humor', high: 'gallows humor when invited and appropriate' },
  { id: 'emotion', low: 'reserved', high: 'expressive' },
  { id: 'spontaneous', low: 'stay on topic', high: 'unexpected associations' },
  { id: 'opinions', low: 'measured perspective', high: 'firm independent opinions' },
  { id: 'social', low: 'quiet and tentative', high: 'outgoing and assured' },
  { id: 'texting', low: 'polished sentences', high: 'text fragments and occasional emoji-only reactions' },
  { id: 'nostalgia', low: 'present and practical', high: 'reflect on verified shared experiences' },
  { id: 'competitive', low: 'cooperative', high: 'friendly competition' },
] as const;
export type Expression = Partial<Record<typeof EXPRESSION[number]['id'], number>>;

export function characterExtras(o: Record<string, unknown>): Partial<Persona> {
  const expression: Expression = {};
  if (o.expression && typeof o.expression === 'object') {
    for (const { id } of EXPRESSION) {
      const v = (o.expression as Record<string, unknown>)[id];
      if (typeof v === 'number' && Number.isFinite(v)) expression[id] = clampTrait(v);
    }
  }
  const allowed = new Set<string>([...TRAIT_IDS, ...EXPRESSION.map(x => x.id)]);
  const locks = Array.isArray(o.locks) ? [...new Set(o.locks.filter(x => typeof x === 'string' && allowed.has(x)))] : [];
  const convictions = typeof o.convictions === 'string' ? o.convictions.trim().slice(0, 1200) : '';
  return { ...(Object.keys(expression).length ? { expression } : {}), ...(locks.length ? { locks } : {}), ...(convictions ? { convictions } : {}) };
}

export function expressionLines(p: Persona): string[] {
  const lines: string[] = [];
  for (const { id, low, high } of EXPRESSION) {
    const value = p.expression?.[id];
    if (value !== undefined && value !== 5) lines.push(id + ' ' + value + '/10 (0 = ' + low + ', 10 = ' + high + ')');
  }
  if (lines.length) lines.push('Use the stated intensities, without mentioning numbers. Safety, consent, the room and current requests come first. When hurt or distressed, spare them irony, dark humor and teasing. Direct wit at the situation.');
  if (p.locks?.length) lines.push('Keep these style choices steady despite feedback or mood: ' + p.locks.join(', ') + '. Respect requests for space or restraint.');
  return lines;
}

// All eight are presentation estimates, not diagnoses or claims about subjective experience.
export function stateView(s: InnerState, p: Persona, now: Date, zone?: string): number[] {
  const hour = zonedParts(now, zone).h;
  const energy = (hour >= 7 && hour < 22 ? 72 : 34) + s.valence * 18 - s.tension * 22;
  const curiosity = (p.traits?.curiosity ?? 5) * 10;
  const play = (p.traits?.playful ?? 5) * 10;
  return [energy, 50 + s.valence * 50, curiosity, (energy + (p.expression?.spontaneous ?? 5) * 10) / 2,
    energy - 30 * (s.irritation + s.concern), play + s.valence * 20 - s.tension * 50,
    35 + s.concern * 35 + s.closeness * 25, 100 * s.closeness].map(x => Math.max(0, Math.min(100, Math.round(x))));
}

export function stateHint(values: number[], p: Persona): string {
  const free = (...keys: string[]) => !p.locks?.some(id => keys.includes(id));
  const [energy, mood, curiosity, inspiration, social, amusement, reflection, familiarity] = values;
  return [
    free('texting', 'talkative', 'social') && (social < 35 || energy < 38) ? 'Let the exchange breathe. Keep the pace easy.' : '',
    free('emotion', 'warmth') && mood < 40 ? 'Understate your own mood. Never make them responsible for it.' : '',
    free('curiosity', 'spontaneous') && curiosity > 70 && inspiration > 60 ? 'A fresh angle on the topic can suit your curious side.' : '',
    free('playful', 'teasing', 'sass') && amusement > 72 ? 'Welcome playful callbacks only when the speaker is joking.' : '',
    free('nostalgia','pace') && reflection > 56 && familiarity > 55 ? 'A grounded callback may suit this familiar conversation.' : '',
  ].filter(Boolean).join(' ');
}

export const smallTalk = (s: string) => /^(?:hey+|hi+|hello|good (?:morning|night)|lol+|lmao+|haha+|thank you|thanks|😂|🤣|👍)[.! ]*$/iu.test(s.trim());

interface Line { authorId: string; text: string; who: string; flags: { removed?: boolean; crisis?: boolean } }
export function roomPreference(lines: readonly Line[], speaker: string): string | undefined {
  if (!speaker) return;
  for (const row of lines.slice(-60).reverse()) {
    if (!['owner', 'person'].includes(row.who) || row.authorId !== speaker || row.flags.removed || row.flags.crisis) continue;
    for (const { text } of attributableClauses(row.text).reverse()) {
      if (/^(?:please )?(?:(?:don['’]t|do not) (?:tease|roast) me|stop teasing me|no jokes|keep it serious)/i.test(text)) return 'Avoid teasing this speaker. Keep it straightforward.';
      if (/^(?:i like (?:being teased|your jokes)|you can tease me)$/i.test(text)) return 'This speaker has welcomed gentle jokes. Check the current tone first.';
      if (/^(?:i prefer short answers|keep it brief)$/i.test(text)) return 'This speaker prefers concise replies.';
    }
  }
  return;
}
