// Only the channel's recent public names are needed for untagged addresses.
// Names help decide when to stay quiet. They never establish identity or permissions.
type User = { id: string; username: string; global_name?: string | null };
type Target = 'self' | 'other' | 'open';
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().trim();
const generic = /^(?:i|i'm|i’m|we|it|this|that|they|he|she|my|you|your|one|can|could|did|do|would|will|does|are|is|what|who|where|when|how|why|anybody|anyone|somebody|someone|everybody|everyone|all|guys|folks|people|team|chat|y'all|y’all|here|there|hey|hello|hi|yo|morning|today|tomorrow|yes|no|yeah|yep|nope|well|so|ok|okay|please|thanks|thank|sorry|wait|wow|lol|haha|happy|any|awesome|fantastic|actually|also|anyway|look|listen|right|sure|nice|good|great|cool|fine|damn|shit|fuck|question|update|random|help)$/iu;
const startsName = (s: string, name: string) => s === name || (s.startsWith(name) && /^[\s,.:!?;…—-]/u.test(s.slice(name.length)));
// 8.3.3: Third-person reporting/descriptive forms after a person's name stay 'open' ("Scott went home",
// "Scott is back", "Scott said...", "Scott's bourbon") while direct address/imperatives ("Scott try...",
// "Scott check this out") yield to the human-to-human exchange as 'other'.
const thirdPersonAfter = /^(?:['’](?:s|d|ll|ve)\b|\s+(?:is|isn't|isn’t|was|wasn't|wasn’t|were|weren't|weren’t|has|hasn't|hasn’t|had|hadn't|hadn’t|does|doesn't|doesn’t|didn't|didn’t|won't|won’t|can't|can’t|couldn't|couldn’t|wouldn't|wouldn’t|shouldn't|shouldn’t|said|says|told|tells|asked|asks|thinks|thought|wants|wanted|did|went|goes|got|gets|made|makes|left|leaves|came|comes|likes|liked|loves|loved|needs|needed|knows|knew|plays|played|called|sent|posted|found|bought|brought|took|gave|kept|just|still|also|already|never|always|really|actually|probably|definitely|might|may|should|and|&|or)\b)/iu;

function nameVariants(raw: string): string[] {
  const n = normalize(raw);
  if (!n || n.length > 64) return [];
  const out = new Set<string>();
  if (!generic.test(n)) out.add(n);
  // Handle stems: "Scott6897" -> "scott", "mike_99" -> "mike"
  const stem = /^([\p{L}]{3,24})[_\-.]?\d{2,}$/u.exec(n)?.[1];
  if (stem && !generic.test(stem)) out.add(stem);
  // First name from multi-word display name: "Scott Jones" -> "scott"
  const firstWord = /^([\p{L}]{3,24})\s+\p{L}/u.exec(n)?.[1];
  if (firstWord && !generic.test(firstWord)) out.add(firstWord);
  return [...out];
}

export class DiscordAddresses {
  readonly #channels = new Map<string, Map<string, number>>();

  clear() { this.#channels.clear(); }

  observe(channel: string, users: User[], now: number, nickname?: string) {
    const names = this.#channels.get(channel) ?? new Map<string, number>();
    this.#channels.delete(channel);
    this.#channels.set(channel, names);
    if (this.#channels.size > 128) this.#channels.delete(this.#channels.keys().next().value!);
    for (const raw of [nickname, ...users.flatMap(u => [u.username, u.global_name])]) {
      if (!raw) continue;
      for (const n of nameVariants(raw)) {
        names.delete(n);
        names.set(n, now);
        if (names.size > 96) names.delete(names.keys().next().value!);
      }
    }
  }

  target(channel: string, text: string, name: string, now: number): Target {
    const raw = text.trim().normalize('NFKC');
    const lead = raw.replace(/^(?:hey|hi|hello|yo|thanks|thank you|good (?:morning|evening|night))[,! ]+\s*/iu, '');
    const greeting = lead !== raw;
    const first = normalize(lead);
    const self = normalize(name);
    const known = this.#channels.get(channel);
    const recent = (n: string) => now - (known?.get(n) ?? -Infinity) < 6 * 60 * 60 * 1000;
    const pair = /^(.{1,64}?)\s+(?:and|&)\s+(.{1,64}?)(?:[,!?:]|$)/u.exec(first);
    if (pair && (greeting || /[,!?:]/u.test(first)) && (recent(pair[1]) || pair[1] === self) && (recent(pair[2]) || pair[2] === self)) {
      return pair[1] === self || pair[2] === self ? 'self' : 'other';
    }
    if (self && startsName(first, '@' + self)) return 'self';
    if (self && startsName(first, self)) {
      if (!greeting && /^\s+(?:is|was|has|said|told|asked|thinks|wants|did|went)\b(?!\s+you\b)/u.test(first.slice(self.length))) return 'open';
      return 'self';
    }
    if (/^@(?!everyone\b|here\b|all\b)[\p{L}\p{N}_]/iu.test(first)) return 'other';
    const suffix = /,\s*@?([^,?!.\n]{1,64})[?!.]*$/u.exec(first)?.[1];
    if (suffix && suffix === self) return 'self';
    if (suffix && recent(suffix)) return 'other';
    const sortedKnown = [...(known?.keys() ?? [])].sort((a, b) => b.length - a.length);
    for (const n of sortedKnown) {
      if (!recent(n) || n === self || !startsName(first, n)) continue;
      const tail = first.slice(n.length);
      if (greeting || /^(?:$|[,!?;:]|\s+(?:can|could|will|would|do|did|are|have|you|please|what|where|why|how)\b)/u.test(tail)) return 'other';
      // 8.3.3: Direct imperative address to a known channel member ("Scott try downloading Diablo 4 again")
      // yields to the human-to-human exchange unless it's third-person reporting ("Scott went home").
      if (thirdPersonAfter.test(tail)) break;
      if (/^\s+[\p{L}]/u.test(tail)) return 'other';
    }
    // A previously unseen name needs a stronger cue than a capitalized word.
    const vocative = /^(\p{L}[\p{L}'’-]{1,31})(.*)$/u.exec(lead);
    if (vocative && !generic.test(vocative[1])) {
      const tail = vocative[2];
      if (/^\s+(?:(?:can|could|will|would|do|did|are|have)\s+you\b|you\s+(?:there|around|free)\b)/iu.test(tail) ||
          (/^\s+(?:what|when|where|why|how|who)(?:['’]s|\s+(?:are|do|did|would|is|was|can|have|will))\b/iu.test(tail)) ||
          (/^[,:]/u.test(tail) && (/^\p{Lu}/u.test(lead) || greeting || /^[,:]\s*(?:can|could|will|would|do|did|are|have|what|why|how|you|please)\b/iu.test(tail))) ||
          (greeting && (!tail || /^[!?.]/u.test(tail) || /^\p{Lu}/u.test(lead)))) return 'other';
    }
    const stripCasualTail = (s: string) => s
      .replace(/(?:[\s,!.?]+(?:lol+|lmao+|lmfao+|haha+|rofl|bruh|bro|man|dude|tho|though|tbh|fr)|[\s\p{Extended_Pictographic}\uFE0F])+$/iu, '')
      .trim();
    const checkTrailingVocative = (chunk: string, requireKnownOrQuestion = false): 'self' | 'other' | undefined => {
      const cleaned = stripCasualTail(chunk);
      if (!cleaned) return undefined;
      const end = /,\s*@?([\p{L}][\p{L}'’-]{1,31})[?!.]*$/u.exec(cleaned)?.[1];
      if (end && !generic.test(end)) {
        if (normalize(end) === self) return 'self';
        if (recent(normalize(end)) || (!requireKnownOrQuestion && /^\p{Lu}/u.test(end))) return 'other';
      }
      const last = /\s+([\p{L}][\p{L}'’-]{1,31})[?!.]*$/u.exec(cleaned)?.[1];
      if (last && !generic.test(last) && !/\b(?:about|with|for|from|of|to|at|by|like|than)\s+[\p{L}][\p{L}'’-]{1,31}[?!.]*$/iu.test(cleaned)) {
        const isKnown = recent(normalize(last));
        const hasDirectCue = /\b(?:you|your|yours|you're|you’re|not worried|hey|thanks|thank)\b/iu.test(cleaned);
        if (normalize(last) === self && hasDirectCue) return 'self';
        if (isKnown && hasDirectCue) return 'other';
        if (!requireKnownOrQuestion && /\byou\b/iu.test(cleaned) && /\?$/u.test(cleaned) && /^\p{Lu}/u.test(last)) return 'other';
      }
      return undefined;
    };
    // 9.0.3: Check first sentence / pre-dash clause too (e.g. "Not worried about that on this system Sara - ..." or "approve your access once you get logged in Scott. It takes...")
    const firstClause = /^(.{4,240}?)(?:\s+[-—–]\s+|[.!?]\s+\S)/u.exec(raw)?.[1];
    if (firstClause) {
      const clauseHit = checkTrailingVocative(firstClause, true);
      if (clauseHit) return clauseHit;
    }
    const wholeHit = checkTrailingVocative(raw, false);
    if (wholeHit) return wholeHit;
    return 'open';
  }
}
