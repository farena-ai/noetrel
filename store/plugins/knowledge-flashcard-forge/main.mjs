import { plugin } from './sara-plugin.mjs';

const KEY = 'flashcards-sm2-v1';
const ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

async function load(sara) {
  const raw = await sara.kv.get(KEY);
  return raw && typeof raw === 'object' && Array.isArray(raw.cards) ? raw : { version: 1, cards: [] };
}
async function save(sara, state) {
  if (state.cards.length > 400) throw new Error('Deck limit reached (max 400 cards).');
  const r = await sara.kv.set(KEY, state);
  if (r?.ok !== true) throw new Error('Could not persist flashcards.');
}

async function run(args, sara) {
  const op = String(args?.operation ?? '');
  const state = await load(sara);

  if (op === 'add') {
    const deck = String(args.deck ?? 'general').trim();
    if (!ID_RE.test(deck)) throw new Error('deck must be 1-48 id characters.');
    const items = Array.isArray(args.cards) ? args.cards.slice(0, 50) : (args.front && args.back ? [{ front: args.front, back: args.back, id: args.id }] : []);
    if (!items.length) throw new Error('Provide front/back or a cards array.');
    let added = 0;
    for (const c of items) {
      const front = String(c.front ?? '').trim().slice(0, 400);
      const back = String(c.back ?? '').trim().slice(0, 800);
      if (!front || !back) continue;
      const id = c.id && ID_RE.test(String(c.id)) ? String(c.id) : `c${Date.now().toString(36)}${added}`;
      state.cards = [...state.cards.filter((x) => x.id !== id), { id, deck, front, back, reps: 0, intervalDays: 1, ease: 2.5, dueAt: new Date().toISOString() }];
      added++;
    }
    await save(sara, state);
    return { content: JSON.stringify({ status: 'added', deck, added, totalCards: state.cards.length }), card: { title: 'Flashcard Forge', lines: [`Added ${added} card(s) to "${deck}" (${state.cards.length} total)`] } };
  }
  if (op === 'review') {
    const id = String(args.id ?? '').trim();
    const quality = Math.min(5, Math.max(0, Math.round(Number(args.quality ?? 3))));
    const card = state.cards.find((c) => c.id === id);
    if (!card) throw new Error(`Unknown card id: ${id}`);
    if (quality < 3) {
      card.reps = 0;
      card.intervalDays = 1;
    } else {
      card.reps += 1;
      card.intervalDays = card.reps === 1 ? 1 : card.reps === 2 ? 6 : Math.round(card.intervalDays * card.ease);
      card.ease = Number(Math.max(1.3, card.ease + (0.1 - (5 - quality) * (0.08 + (5 - quality) * 0.02))).toFixed(2));
    }
    card.dueAt = new Date(Date.now() + card.intervalDays * 86_400_000).toISOString();
    await save(sara, state);
    return { content: JSON.stringify({ status: 'reviewed', card }) };
  }
  if (op === 'due') {
    const now = Date.now();
    const deck = args.deck ? String(args.deck).trim() : '';
    const due = state.cards.filter((c) => (!deck || c.deck === deck) && Date.parse(c.dueAt) <= now);
    return { content: JSON.stringify({ dueCount: due.length, total: state.cards.length, cards: due.slice(0, 30) }), card: { title: 'Due Flashcards', lines: [`${due.length} card(s) due right now${deck ? ` in "${deck}"` : ''}`] } };
  }
  if (op === 'export_tsv') {
    const deck = args.deck ? String(args.deck).trim() : '';
    const list = deck ? state.cards.filter((c) => c.deck === deck) : state.cards;
    const tsv = list.map((c) => `${c.front.replace(/[\t\r\n]+/g, ' ')}\t${c.back.replace(/[\t\r\n]+/g, ' ')}\t${c.deck}`).join('\n');
    return { content: JSON.stringify({ count: list.length, tsv }) };
  }
  throw new Error('operation must be add, review, due or export_tsv.');
}

plugin({
  tools: [{
    name: 'flashcards',
    description: 'Manage SM-2 spaced-repetition flashcards: add, review (quality 0-5), due, export_tsv.',
    permission: 'ask',
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['operation'],
      properties: {
        operation: { type: 'string', enum: ['add', 'review', 'due', 'export_tsv'] },
        deck: { type: 'string' },
        id: { type: 'string' },
        front: { type: 'string' },
        back: { type: 'string' },
        quality: { type: 'number' },
        cards: { type: 'array', items: { type: 'object' } },
      },
    },
    run,
  }],
});
