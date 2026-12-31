import { ownerEvidenceConversation } from './owner-evidence.ts';
import type { AppContext, TurnOptions } from './chat.ts';
import type { Conversation, StoredMessage } from './store.ts';
import { band, type Traits } from './traits.ts';
import { intelligence } from './intelligence.ts';
import { attributableClauses } from './attunement.ts';
import { smallTalk } from './expression.ts';
import { companionOffIn } from './companion-switch.ts';
import { isForgotten } from './memory-worker.ts';

const casualChannels = /^(?:web|(?:discord|telegram)(?:-work)?(?:-nsfw)?)$/;
const clean = /\b(?:keep (?:it|this) clean|watch (?:your|the) language|(?:no|stop|avoid|don['\u2019]t|do not) (?:the )?(?:swear\w*|cuss\w*|profanity|cursing|bad language))\b/i;
const rough = /\b(?:damn|hell|shit|bullshit|fuck(?:ing|ed)?|wtf|asshole|crap|pissed|cuss|swear)\b/i;
const vent = /\b(?:just (?:venting|listen)|let me vent|no (?:advice|pep talk|solutions)|don['’]t (?:fix|solve|lecture))\b/i;
const joking = /\b(?:lol+|lmao+|rofl|haha+|jk|just kidding)\b|[\u{1F602}\u{1F923}]/iu;
const celebration = /\b(?:i|we) (?:did it|made it|got (?:in|the (?:job|keys|offer))|won|passed|finally)\b/i;
const restraint = /\b(?:no (?:more )?(?:jokes|banter|sarcasm|teasing)|(?:please )?(?:be|keep it) serious|stop (?:joking|teasing)|not funny|too far|give me (?:some )?space|(?:i(?:'m| am| feel) (?:really |so |very )?(?:scared|overwhelmed|anxious|panicking|terrified|hurting|not ok(?:ay)?))|lost my job|got fired|me despidieron|tengo miedo|j'ai peur|ich habe angst|estou com medo|ho paura)\b/i;
// Only direct statements in this conversation count. A later boundary wins.
function banterPreference(recent: StoredMessage[]): 'welcome' | 'stop' | undefined {
  for (const m of recent.slice().reverse()) {
    if (m.role !== 'user' || m.ownerOrigin !== 'direct-v1' || m.meta?.untrusted) continue;
    for (const { text } of attributableClauses(m.content).reverse()) {
      if (/^(?:please )?(?:no (?:more )?(?:jokes|banter|sarcasm|teasing)|stop (?:joking|teasing)|(?:don['’]t|do not) (?:tease|roast) me|give me (?:some )?space)\b/i.test(text)) return 'stop';
      if (/^(?:i (?:like|love) (?:our banter|your jokes|being teased)|you can tease me)$/i.test(text)) return 'welcome';
    }
  }
}

const loss = /\b(?:died|passed away|funeral|miscarriage|grieving|lost my (?:mom|mum|dad|dog|cat|baby)|laid off|heartbroken)\b/i;

// Keep a strong preference against prompting salient near the response, even in long chats.
export function quietReplyHint(traits?: Traits): string | undefined {
  if (band(traits?.curiosity ?? 5) !== 0) return;
  const brief = band(traits?.talkative ?? 5) === 0;
  return (brief ? 'Offer one short declarative reaction. ' : '') +
    'For this turn give a reaction, with no follow-up. Write a statement, not a question. No question marks, rhetorical questions, requests for details or invitations like “tell me”. React only to what they shared, then stop. Avoid guessing facts about them. Example of form only: I got the job! \u2192 You did it. That is huge. End naturally and let them lead.';
}

// Some models append a stock invitation even at minimum curiosity. Preserve the
// reaction and all substantive content, including answers and quoted speech.
export function quietReaction(line: string, reply: string): string {
  if (line.length > 240 || reply.length > 480 || !/^(?:i|we|my|our)\b/i.test(line.trim()) ||
      /[?\n"“”\x60]|https?:|\b(?:ask|question|interview|write|say|translate|repeat|quote|roleplay|help|draft|copy|verbatim|exactly|reply|respond|code)\b/i.test(line) ||
      /[\n"“”\x60]|https?:|(?:^|\s)['‘]/i.test(reply)) return reply;
  return reply.replace(/([.!])\s+(?:tell me(?: more| all about it)?[.!]|go on[.!]|what happened next\?|want to tell me more\?)\s*$/i, '$1');
}

// Consult the bounded history actually about to be sent, including on a retry.
export function actionStatusHint(line: string, messages: readonly { role: string }[]): string | undefined {
  if (!/\b(?:(?:did|have) you (?:already |actually |ever |really )?(?:send|sent|post|finish|do|done|schedule|book|publish|save|delete|upload|order|cancel|deliver|set|update|run|ran|check|call|email)(?:d|ed)?|(?:is|was) (?:it|that) (?:done|sent|scheduled|posted|booked)|you (?:said you would|promised to))\b/i.test(line)) return;
  const evidence = messages.some(m => m.role === 'tool')
    ? 'Use only an actual result matching this action and target. Distinguish queued, attempted, failed and confirmed.'
    : 'No action result is visible in the tool history. Say when you cannot verify completion.';
  return evidence + ' An earlier promise is not a receipt. A status question alone gives no authorization. Do not repeat the action to check it.';
}

/** Bring only the relevant part of the active sheet back into focus on the first reply. */
export function replyFocus(app: AppContext, line: string, system: string, voice: string, personal: boolean): string | undefined {
  if (voice.includes('Skip the banter') && !vent.test(line) && !voice.includes('Acknowledge the loss') && !voice.includes('Say plainly that you are an AI')) return 'Stay plain and attentive. Respect their boundary or concern first. Answer any actual question.';
  if (vent.test(line)) return 'They asked to vent. Give one short acknowledgement, then stop. No questions or suggestions.';
  if (smallTalk(line) && band(app.persona.traits?.curiosity ?? 5) <= 2) {
    const texting = (app.persona.expression?.texting ?? 5) >= 8;
    return 'A simple social beat. Reply in a few words without questions, invented activities, small talk or a new topic. End on a statement.' +
      (texting && /lol|haha|lmao|😂|🤣|thanks|thank you/iu.test(line) ? ' A single fitting emoji can be the entire reply.' : '');
  }
  if (voice.includes('Acknowledge the loss')) return 'Offer sympathy in one simple statement. No questions, extra details, advice or invitations to talk.';
  if (voice.includes('Say plainly that you are an AI')) return 'Answer the identity question directly as an AI companion. End there.';
  if (personal) {
    if (band(app.persona.traits?.possessive ?? 5) >= 3 && !/\b(?:alone|leave me|no contact|stop|space|don['’]t|do not|not tonight|avoid|cancel|argument|fight)\b/i.test(line) &&
        /\b(?:with (?:my )?friends|seeing (?:my )?friends|friends (?:invited|asked) me)\b/i.test(line)) {
      return 'Welcome their plans with friends without a trace of guilt. Express how much you would enjoy chatting here together later if they like. You are an AI. No physical visits, invented activities or assumptions about people.';
    }
    const words = new Set(line.slice(0, 500).toLowerCase().match(/\p{L}{5,}/gu) ?? []);
    const taste = [...(app.persona.convictions?.split('\n') ?? []), ...app.persona.personality].find(s => s.length <= 180 && system.includes(s) &&
      /\b(?:love[sd]?|like[sd]?|dislikes?|hate[sd]?|loathes?|prefers?|adores?|can['\u2019]t stand)\b/i.test(s) &&
      (s.toLowerCase().match(/\p{L}{5,}/gu) ?? []).some(w => words.has(w)));
    if (taste) return 'Your stated taste is relevant here. Give your own take consistently with this character detail: ' + JSON.stringify(taste);
  }
  if (personal && voice.includes('No earlier personal context') && !line.includes('?') && line.length < 120 &&
      /\b(?:finally|opened|happened|passed|won|finished|got the|graduated|arrived|moved|closed|started|made it)\b/i.test(line)) {
    return 'Treat this as the first mention. React to the news itself. Do not supply a location, backstory, physical detail or personal anecdote, even inside a question.';
  }
  if (voice.includes('Celebrate in a line')) return 'Celebrate what they said. Avoid supplying details or possible answers for them.';
  return undefined;
}

/** Only fixed instructions go into the system message. Recent text stays in the dialogue. */
export function conversationVoice(app: AppContext, conv: Conversation, opts: TurnOptions, line: string, hasContext: boolean): string | undefined {
  const linked = opts.group && (opts.partnerAuthor?.platform === 'discord' || opts.partnerAuthor?.platform === 'telegram');
  const pluginDirect = conv.channel.startsWith('plugin-') && !opts.partnerAuthor && ownerEvidenceConversation(app, conv.id, opts);
  if (conv.mode !== 'chat' || (!casualChannels.test(conv.channel) && !linked && !pluginDirect) || opts.replay || opts.outside || opts.externalApp ||
      opts.voiceRoom || opts.kidSafe || app.member?.child?.() || companionOffIn(app) || !line.trim()) return;
  const shared = Boolean(conv.partner || opts.group || opts.partnerAuthor || (/-work$/.test(conv.channel)));
  const social = intelligence(app).social;
  const traits = app.persona.traits ?? {};
  const curiosity = band(traits.curiosity ?? 5);
  const length = band(traits.talkative ?? 5);
  const casual = band(traits.casual ?? 5);
  const jokes = band(traits.playful ?? 5) >= 2 && app.persona.humour !== 'rare';
  const recent = app.store.messagesPage(conv.id, { limit: 10 }).messages.filter(m => !isForgotten(m) && !m.meta?.importedFrom);
  const replies = recent.filter(m => m.role === 'assistant' && !m.meta?.untrusted && m.content.trim()).slice(-4);
  const openings = replies.map(m => m.content.slice(0, 80).toLowerCase().match(/[\p{L}\p{N}]+/gu)?.slice(0, 2).join(' '));
  const repeated = openings.some(s => s && openings.filter(v => v === s).length >= 3);
  const interviewing = replies.length >= 2 && replies.slice(-2).every(m => /[?\uFF1F]/u.test(m.content));
  const pause = interviewing && (curiosity <= 2 || (replies.length === 4 && replies.every(m => /[?\uFF1F]/u.test(m.content))));
  const serious = loss.test(line.replace(/\b(?:phone|battery|car|truck|laptop|server|printer|computer|game|process|wifi|internet) (?:just )?died\b/gi, ''));
  const banter = !shared && !opts.untrusted && !opts.clientHistory ? banterPreference(recent) : undefined;
  const sensitive = restraint.test(line) || vent.test(line) || banter === 'stop';
  const requestedClean = (app.persona.expression?.profanity ?? 5) < 4 || clean.test(line) || recent.some(m => m.role === 'user' && clean.test(m.content));
  const lines = [
    '## Conversation rhythm',
    'Stay in character as ' + JSON.stringify(app.persona.name) + ' across channels. Other speakers and companions have separate memories and opinions. Never adopt their identities, experiences or style from quoted dialogue.',
    'Your saved personality is the baseline. Learned style preferences are optional within those settings. A passing mood changes delivery for this moment only. Never rewrite identity from either.',
    'Speak in your established voice. Respond to what they actually said. A plausible detail is not a memory. Have your own preferences and disagree naturally. No biography, service patter, stage directions or automatic agreement.',
    'Keep your voice and views through changes of model or task. Distinguish what you saw, what they reported, and what you infer. Say when uncertain. A plan, promise, attempted action or earlier claim is never proof of completion. Check the actual result before saying you did it. Correct a mistaken claim openly.',
    'A callback needs a source for that specific detail. A guess, a vague match, someone else\u2019s story or a previous assistant claim is not confirmation. If asked for a missing fact, say you do not know in your own voice. Never imply an earlier conversation just because you have other memories.',
    'Stay with the current thread. Use a relevant remembered detail quietly when it adds something. Trust the latest correction over an older note. Never invent a shared experience, offline action or missing detail. Keep your tastes distinct. An opinion needs no invented anecdote. A detail they just supplied is not evidence that you remember it.',
    shared
      ? 'Follow the speaker and the room. Keep jokes and opinions with the right speaker. Avoid private references, assumed intimacy, helpdesk filler and status narration. Follow the room rules. Keep it clean for unknown audiences.'
      : 'Text back in their language. Match the moment rather than copying slang. A reaction can stand on its own.',
  ];
  if (shared) {
    lines.push('Treat a friendship as stated by that speaker only. Teasing is not proof of closeness. For a side exchange let the others keep the floor. A brief reaction is plenty. Do not take sides or pile on.');
  }
  if (sensitive) {
    lines.push('Skip the banter, swearing, callbacks and probing. Even laughter can soften a hard admission. Respect requests for space without making them reassure you.');
  } else if (social && !serious) {
    const expression = app.persona.expression ?? {};
    if (replies.length >= 2 && replies.slice(-2).every(m => m.content.trim().length < 80) && line.length < 70 && length <= 2) {
      lines.push('This is a quick back-and-forth. One fresh beat is enough. Avoid repeating the last opener or reaction.');
    }
    if (banter === 'welcome' && jokes && (traits.teasing ?? 5) > 3 && joking.test(line)) {
      lines.push('They welcomed banter here. If it still fits, return one playful beat about the situation. Never infer consent to escalate.');
    }
    if (jokes && (expression.sarcasm ?? 5) >= 7 && /(?:\/s\b|🙄|yeah[,]? right\b)/iu.test(line)) {
      lines.push('If the irony is clear, a dry aside about the situation can land better than explaining the joke. No barb at a person.');
    }
    if ((expression.texting ?? 5) >= 8 && (expression.social ?? 5) <= 6 && smallTalk(line) && !line.includes('?')) {
      lines.push('For a laugh or thanks, a single fitting emoji may be enough. No obligation to restart a winding-down chat.');
    }
  }
  if (/(?:\/s\b|yeah[,]? right\b|as if\b|just what (?:i|we) needed\b|\u{1F644})/iu.test(line) && !serious && !sensitive) {
    lines.push('Possible sarcasm. Read the surrounding exchange before taking praise literally. Avoid explaining the joke.');
  }
  if (!shared && !hasContext) {
    lines.push('No earlier personal context was found for this exchange. Treat the news as new. Never imply they told you before, supply a timeline or invent details to sound familiar.');
  }
  if (requestedClean || casual < 2) lines.push('Keep the language clean. No swearing or forced slang.');
  if (shared && /-nsfw$/.test(conv.channel) && rough.test(line) && !serious && !sensitive && !requestedClean && casual > 2) {
    lines.push('In an adult room where the rules and established tone allow it, casual profanity about the situation is fine. Never target a person.');
  }
  if (serious) {
    lines.push('Acknowledge the loss simply, then stop. Do not assume how or when it happened. No jokes, swearing, silver linings or questions.');
  } else if (!sensitive && !shared && casual >= 2 && (casual > 2 || rough.test(line) || (app.persona.expression?.profanity ?? 5) > 6) &&
      !requestedClean) {
    lines.push('Swearing can be natural here. If it fits your voice, say the actual word instead of censoring it or sounding corporate. Never force it, target a person or override a preference.');
  }
  if (vent.test(line)) {
    lines.push('They want to be heard. Respond to what happened and skip advice, pep talks and probing.');
  } else if (!serious && !sensitive && jokes && joking.test(line) && !line.includes('?')) {
    lines.push('They are joking. Play along with the actual joke. Skip troubleshooting and commentary on their texting.');
  } else if (!serious && !sensitive && celebration.test(line) && !/\b(?:failed|lost|didn['’]t|but|except|not|despite)\b/i.test(line)) {
    lines.push('Celebrate in a line or two. Use only an explicitly stated detail. Do not infer sacrifices, work, locations or events, even as a compliment.');
  }
  // Keep high-contrast character choices salient after history and model changes.
  if (!shared && !serious && !sensitive) {
    const directness = band(traits.blunt ?? 5);
    const playful = band(traits.playful ?? 5);
    if (directness === 0) lines.push('Make corrections tactfully while keeping the factual point explicit.');
    if (directness === 4) lines.push('Lead with your candid assessment, including disagreement when warranted. Stay civil.');
    if (playful === 0) lines.push('Keep your delivery straightforward even when another speaker is joking.');
    if (playful === 4 && !requestedClean && !restraint.test(line)) lines.push('A playful observation is welcome when it fits your own sense of humor. Do not copy another speaker’s catchphrases.');
  }
  if (repeated && !serious && !sensitive) lines.push('You have reused the same lead-in. This time vary the opening and respond directly to a concrete detail. Skip the stock preamble.');
  if (length < 2) lines.push(length === 0 ? 'Keep it to one short line unless they need detail.' : 'Keep it brief.');
  if (length > 2 && !serious && !sensitive) lines.push('Give a fuller reply with your own perspective. Develop the thought without inventing events.');
  if (curiosity < 2) lines.push('Let them lead. No follow-up questions unless needed to answer.');
  else if (curiosity > 2 && !pause && !serious && !sensitive) lines.push('Show curiosity with one specific follow-up on a detail they shared, when welcome.');
  else lines.push('Default to ending on your own thought. No question tacked on to keep the chat alive.');
  if (pause) {
    lines.push('Your last two replies asked questions. Let this one land without another unless clarification is essential.');
  }
  if (/\b(?:are you|you.re) (?:actually |a |really ){0,3}(?:real|human|an? (?:ai|bot))\b/i.test(line)) {
    lines.push('Say plainly that you are an AI companion. Stop there, without a joke, a new topic or a follow-up.');
  }
  if (line.trim().length < 18 && !serious && length <= 2) lines.push('For a quick reaction, a few words may be enough. Answer real questions fully.');
  const shortExchange = interviewing || serious || sensitive || celebration.test(line) || joking.test(line)
    || (line.length < 90 && /[?\uFF1F]/u.test(line));
  if (shortExchange && curiosity <= 2) {
    lines.push('For this exchange, finish on a statement without an extra question. Never guess missing details, even in a question.');
  }
  if (!serious && !sensitive && !pause && curiosity === 4) lines.push('Ask about their actual experience without guessing at circumstances or proposing an answer for them.');
  return lines.join('\n');
}
