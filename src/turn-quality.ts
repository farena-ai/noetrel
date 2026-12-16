import { revision } from './episodes.ts';
import type { StoredMessage } from './store.ts';
import type { AppContext } from './chat.ts';
import type { StreamEvent } from './providers/types.ts';
import type { CheckResult } from './coding-evidence.ts';

type Sample = { model: string; retrieval?: number; first?: number; generation?: number; error?: boolean;
  coding?: CheckResult; dialogue?: 'accepted' | 'rejected'; reply?: number };
const samples = new WeakMap<AppContext['store'], Sample[]>();
export const WINDOW = 256;

export function measure(app: AppContext, sample: Sample) {
  if (app.demo || app.member || app.offRecord) return;
  const list = samples.get(app.store) ?? [];
  if (sample.reply) {
    const previous = list.findIndex(s => s.reply === sample.reply);
    if (previous >= 0) list.splice(previous, 1);
  }
  list.push({ ...sample, model: sample.model.slice(0, 160) });
  if (list.length > WINDOW) list.shift();
  samples.set(app.store, list);
}

export async function* timed(app: AppContext, model: string, stream: AsyncIterable<StreamEvent>): AsyncGenerator<StreamEvent> {
  const start = performance.now();
  let first: number | undefined;
  let done = false;
  try {
    for await (const event of stream) {
      if (event.type === 'text' && event.text) first ??= performance.now();
      yield event;
    }
    done = true;
  } finally {
    measure(app, { model, error: !done, ...(first === undefined ? {} :
      { first: first - start, generation: performance.now() - first }) });
  }
}

export function quality(app: AppContext) {
  const list = samples.get(app.store) ?? [];
  const median = (values: number[]) => {
    if (!values.length) return null;
    values.sort((a,b) => a - b);
    const mid = Math.floor(values.length / 2);
    return Math.round((values[mid] + values[Math.floor((values.length - 1) / 2)]) / 2);
  };
  return [...new Set(list.map(s => s.model).reverse())].slice(0, 16).map(model => {
    const rows = list.filter(s => s.model === model);
    const time = (k: 'retrieval' | 'first' | 'generation') => median(rows.flatMap(s => s[k] === undefined ? [] : [s[k]]));
    const votes = rows.filter(s => {
      if (!s.reply) return false;
      const m = app.store.messageById(s.reply);
      const c = m && app.store.getConversation(m.conversationId);
      const source = [...(opportunities.get(app.store) ?? [])].find(([, offer]) => offer.id === s.reply)?.[0];
      const request = source ? app.store.messageById(source) : undefined;
      return c && !c.private && !c.archivedAt && request && !request.meta?.forgotten && rateable(app, request)?.id === s.reply;
    });
    return { model, retrieval: time('retrieval'), first: time('first'), generation: time('generation'),
      calls: rows.filter(r => r.error !== undefined).length, interrupted: rows.filter(r => r.error).length,
      passed: rows.filter(r => r.coding === 'passed').length, failed: rows.filter(r => r.coding === 'failed').length,
      unchecked: rows.filter(r => r.coding === 'unchecked').length,
      accepted: votes.filter(r => r.dialogue === 'accepted').length, rated: votes.length };
  });
}

type Opportunity = { id: number; model: string; stamp: string };
const opportunities = new WeakMap<AppContext['store'], Map<number, Opportunity>>();
export function offerRating(app: AppContext, ownerId: number, answer: StoredMessage, model: string) {
  const list = opportunities.get(app.store) ?? new Map<number, Opportunity>();
  if (list.size >= WINDOW) list.delete(list.keys().next().value!);
  list.set(ownerId, { id: answer.id, model: model.slice(0, 160), stamp: revision(answer) });
  opportunities.set(app.store, list);
}

export function rateable(app: AppContext, source: StoredMessage) {
  const offer = opportunities.get(app.store)?.get(source.id);
  if (!offer) return;
  const reply = app.store.messageById(offer.id);
  if (!reply || reply.conversationId !== source.conversationId || reply.role !== 'assistant' || reply.meta?.forgotten ||
      reply.meta?.blocked || reply.meta?.interrupted || reply.meta?.scene || revision(reply) !== offer.stamp) return;
  return { id: reply.id, model: offer.model, text: app.redactor.redact(reply.content.slice(0, 300)) };
}
