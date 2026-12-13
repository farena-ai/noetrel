// Short-lived participation state. No message bodies, names or cross-channel identity.
type Target = 'self' | 'other' | 'open';
type Session = { until: number; lead: 'self' | 'other' | 'closed' };
const quiz = /(?:\b(?:quiz|question)\s*#?\d+|(?:^|\s)a[.):]\s+[\s\S]*?\bb[.):]\s+)/i;
const done = /^(?:i['’]?m good|all done|i['’]?m done|that['’]?s (?:all|enough|it)|let['’]?s stop|no more|thanks?\s+(?:everyone|all|guys|girls|folks))[\s!,.]*(?:(?:everyone|all|guys|girls|folks|thanks|thank you|for now)[\s!,.]*)*$/i;
const invite = /\b(?:everyone|anyone|all of you|anybody|you all|both of you|thoughts)\b/i;
const follow = /^(?:yes|no|ok(?:ay)?|sure|right|thanks?|why|how so|and|but|what about|what if|can you|do you|did you|could you|still|now|it|that|this|so)\b/i;
const answer = /^(?:i (?:think|choose|pick) |(?:my )?answer (?:is )?)?[a-f](?:[.,)!?]|$)/i;
export class Floor {
  readonly #turns = new Map<string, Session>();
  clear() { this.#turns.clear(); }
  #set(key: string, lead: Session['lead'], until: number) {
    this.#turns.delete(key);
    this.#turns.set(key, { lead, until });
    if (this.#turns.size > 512) this.#turns.delete(this.#turns.keys().next().value!);
  }
  sent(channel: string, text: string, now: number, speaker: string) {
    if (quiz.test(text)) {
      this.#set(channel, 'self', now + 180000);
      this.#set(channel + ':' + speaker, 'self', now + 90000);
    }
  }
  decide(channel: string, speaker: string, raw: string, bot: boolean, target: Target, now: number) {
    const key = channel + ':' + speaker;
    const recent = (k: string) => (this.#turns.get(k)?.until ?? 0) > now ? this.#turns.get(k)?.lead : undefined;
    const text = raw.replace(/[*_]/g, '').trim().slice(0, 1600);
    if (bot) {
      if (target === 'self' && /\b(?:already (?:called|answered|said)|same close|already done|i agree with you)\b/i.test(text) && !text.includes('?')) return 'peer';
      if (quiz.test(text) && recent(channel) !== 'self') this.#set(channel, 'other', now + 180000);
      return target === 'self' ? 'direct' : invite.test(text) && text.includes('?') && target === 'open' ? 'open' : 'peer';
    }
    if (target !== 'open') {
      this.#set(key, target, now + 90000);
      return target === 'self' ? 'direct' : 'addressed elsewhere';
    }
    const leader = recent(channel);
    const prior = recent(key);
    if (done.test(text)) {
      this.#set(key, 'closed', now + 90000);
      if (prior === leader) this.#turns.delete(channel);
      return prior === 'self' || (!prior && leader === 'self') ? 'farewell' : 'closed';
    }
    if (invite.test(text)) {
      this.#turns.delete(key);
      return 'open';
    }
    if (leader && (answer.test(text) || /^(?:next|continue|another|go on)\b/i.test(text))) {
      this.#set(key, leader, now + 90000);
      return leader === 'self' ? 'lead' : 'other leader';
    }
    if (prior && prior !== 'self' && follow.test(text)) return 'follow-up elsewhere';
    return 'open';
  }
}

export type Receipt = 'visual' | 'description' | 'file';
export function receiptNote(kind: unknown) {
  if (kind === 'visual') return ' [Your earlier turn received visual input. Use your public answer for continuity. The original may be unavailable now. Do not infer complete coverage.]';
  if (kind === 'description') return ' [An earlier turn received a visual description only. Distinguish that from seeing the original.]';
  if (kind === 'file') return ' [An earlier turn received file content, possibly an excerpt. Only rely on details already discussed.]';
  return '';
}

// Limit correction to an unqualified first-person delivery contradiction.
export function revise(reply: string, prior: Receipt | undefined, hearsay: boolean) {
  if (reply.length > 800 || /[\x60\n]|https?:|["“]/.test(reply)) return reply;
  if (prior === 'visual' && /^(?:[\w -]{1,24}, )?(?:the (?:photo|image|picture|screenshot) (?:didn['’]?t (?:land|come through)|(?:is|was) (?:still )?blank on my side)|i (?:never (?:saw|got|received)|didn['’]?t (?:see|get|receive)) (?:the|that|your) (?:photo|image|picture|screenshot))\b/i.test(reply))
    return 'I had visual input earlier. I can go by what I said then, but I can’t verify any new details from this message.';
  if (hearsay && /^i (?:can )?see (?:it|the (?:photo|image|picture|screenshot)) (?:now|clearly)[.! ]*$/i.test(reply))
    return 'I can’t verify that from a secondhand description.';
  return reply;
}

export function duplicate(a: string, b: string) {
  // Preserve word order, negation, answer letters and numeric differences.
  const normalize = (s: string) => s.toLowerCase().replace(/[*_~]/g, '').replace(/[.!]+$/, '').replace(/,\s+/g, ' ').replace(/\s+/g, ' ').trim();
  const x = normalize(a);
  return x.split(' ').length >= 4 && x === normalize(b);
}

export interface DiscordTurn {
  bot: boolean;
  input?: Receipt;
  social: boolean;
  direct: boolean;
  farewell: boolean;
}

export function naturalReply(text: string, previous: string[]) {
  if (text.length > 650 || /[\x60\n]/.test(text)) return text;
  const plain = text.replace(/^\((?:I |she )[^()]{0,110}\b(?:gasp|blink|squint|lean|smile|nod|grin|laugh|chuckle)\w*\b[^()]{0,90}\)\s+(?=\S)/i, '');
  const sentences = plain.split(/(?<=[.!?])\s+/);
  while (sentences.length > 1) {
    const last = sentences.at(-1)!;
    if (last.length < 14 || !previous.some(p => p.toLowerCase().endsWith(last.toLowerCase()))) break;
    sentences.pop();
  }
  return sentences.join(' ');
}
