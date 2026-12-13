import type { AppContext, TurnOptions } from './chat.ts';
import type { Conversation } from './store.ts';
import { band, type Traits } from './traits.ts';
import { smallTalk } from './expression.ts';
import { companionOffIn } from './companion-switch.ts';
import { isForgotten } from './memory-worker.ts';

const casualChannels = /^(?:web|(?:discord|telegram)(?:-nsfw)?)$/;
const clean = /\b(?:keep (?:it|this) clean|watch (?:your|the) language|(?:no|stop|avoid|don['\u2019]t|do not) (?:the )?(?:swear\w*|cuss\w*|profanity|cursing|bad language))\b/i;
const rough = /\b(?:damn|hell|shit|bullshit|fuck(?:ing|ed)?|wtf|asshole|crap|pissed|cuss|swear)\b/i;
const vent = /\b(?:just (?:venting|listen)|let me vent|no (?:advice|pep talk|solutions)|don['’]t (?:fix|solve|lecture))\b/i;
const joking = /\b(?:lol+|lmao+|rofl|haha+|jk|just kidding)\b|[\u{1F602}\u{1F923}]/iu;
const celebration = /\b(?:i|we) (?:did it|made it|got (?:in|the (?:job|keys|offer))|won|passed|finally)\b/i;
const loss = /\b(?:died|passed away|funeral|miscarriage|grieving|lost my (?:mom|mum|dad|dog|cat|baby)|laid off|heartbroken)\b/i;

// Keep a strong preference against prompting salient near the response, even in long chats.
export function quietReplyHint(traits?: Traits): string | undefined {
  if (band(traits?.curiosity ?? 5) !== 0) return;
  const brief = band(traits?.talkative ?? 5) === 0;
  return (brief ? 'Offer one short declarative reaction. ' : '') +
    'For this turn give a reaction, with no follow-up. Write a statement, not a question. Do not ask anything, even rhetorically. Avoid guessing facts about them. Example of form only: I got the job! \u2192 You did it. That is huge. End naturally and let them lead.';
}

/** Bring only the relevant part of the active sheet back into focus on the first reply. */
export function replyFocus(app: AppContext, line: string, system: string, voice: string, personal: boolean): string | undefined {
  if (vent.test(line)) return 'They asked to vent. Give one short acknowledgement, then stop. No questions or suggestions.';
  if (smallTalk(line) && band(app.persona.traits?.curiosity ?? 5) <= 2) {
    const texting = (app.persona.expression?.texting ?? 5) >= 8;
    return 'A simple social beat. Reply in a few words without questions, invented activities, small talk or a new topic. End on a statement.' +
      (texting && /lol|haha|lmao|😂|🤣|thanks|thank you/iu.test(line) ? ' A single fitting emoji can be the entire reply.' : '');
  }
  if (voice.includes('Acknowledge the loss')) return 'Offer sympathy in one simple statement. No questions, extra details, advice or invitations to talk.';
  if (voice.includes('Say plainly that you are an AI')) return 'Answer the identity question directly as an AI companion. End there.';
  if (personal) {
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
  if (conv.mode !== 'chat' || (!casualChannels.test(conv.channel) && !linked) || opts.replay || opts.outside || opts.externalApp ||
      opts.voiceRoom || opts.kidSafe || app.member?.child?.() || companionOffIn(app) || !line.trim()) return;
  const shared = Boolean(conv.partner || opts.group || opts.partnerAuthor);
  const traits = app.persona.traits ?? {};
  const curiosity = band(traits.curiosity ?? 5);
  const length = band(traits.talkative ?? 5);
  const casual = band(traits.casual ?? 5);
  const jokes = band(traits.playful ?? 5) >= 2 && app.persona.humour !== 'rare';
  const recent = app.store.messagesPage(conv.id, { limit: 10 }).messages.filter(m => !isForgotten(m) && !m.meta?.importedFrom);
  const replies = recent.filter(m => m.role === 'assistant' && m.content.trim()).slice(-2);
  const serious = loss.test(line.replace(/\b(?:phone|battery|car|truck|laptop|server|printer|computer|game|process|wifi|internet) (?:just )?died\b/gi, ''));
  const requestedClean = (app.persona.expression?.profanity ?? 5) < 4 || clean.test(line) || recent.some(m => m.role === 'user' && clean.test(m.content));
  const lines = [
    '## Conversation rhythm',
    'Speak in your established voice. Respond to what they actually said. A plausible detail is not a memory. Have your own preferences and disagree naturally. No biography, service patter, stage directions or automatic agreement.',
    'A callback needs a source for that specific detail. A guess, a vague match, someone else\u2019s story or a previous assistant claim is not confirmation. If asked for a missing fact, say you do not know in your own voice. Never imply an earlier conversation just because you have other memories.',
    'Stay with the current thread. Use a relevant remembered detail quietly when it adds something. Trust the latest correction over an older note. Never invent a shared experience, offline action or missing detail. Keep your tastes distinct. An opinion needs no invented anecdote. A detail they just supplied is not evidence that you remember it.',
    shared
      ? 'Follow the speaker and the room. Keep jokes and opinions with the right speaker. Avoid private references, assumed intimacy, helpdesk filler and status narration. Follow the room rules. Keep it clean for unknown audiences.'
      : 'Text back in their language. Match the moment rather than copying slang. A reaction can stand on its own.',
  ];
  if (shared) {
    lines.push('Treat a friendship as stated by that speaker only. Teasing is not proof of closeness. For a side exchange let the others keep the floor. A brief reaction is plenty. Do not take sides or pile on.');
  }
  if (/(?:\/s\b|yeah[,]? right\b|as if\b|just what (?:i|we) needed\b|\u{1F644})/iu.test(line) && !serious) {
    lines.push('Possible sarcasm. Read the surrounding exchange before taking praise literally. Avoid explaining the joke.');
  }
  if (!shared && !hasContext) {
    lines.push('No earlier personal context was found for this exchange. Treat the news as new. Never imply they told you before, supply a timeline or invent details to sound familiar.');
  }
  if (requestedClean || casual < 2) lines.push('Keep the language clean. No swearing or forced slang.');
  if (shared && /-nsfw$/.test(conv.channel) && rough.test(line) && !serious && !requestedClean && casual > 2) {
    lines.push('In an adult room where the rules and established tone allow it, casual profanity about the situation is fine. Never target a person.');
  }
  if (serious) {
    lines.push('Acknowledge the loss simply, then stop. Do not assume how or when it happened. No jokes, swearing, silver linings or questions.');
  } else if (!shared && casual >= 2 && (casual > 2 || rough.test(line) || (app.persona.expression?.profanity ?? 5) > 6) &&
      !requestedClean) {
    lines.push('Swearing can be natural here. If it fits your voice, say the actual word instead of censoring it or sounding corporate. Never force it, target a person or override a preference.');
  }
  if (vent.test(line)) {
    lines.push('They want to be heard. Respond to what happened and skip advice, pep talks and probing.');
  } else if (!serious && jokes && joking.test(line) && !line.includes('?')) {
    lines.push('They are joking. Play along with the actual joke. Skip troubleshooting and commentary on their texting.');
  } else if (!serious && celebration.test(line)) {
    lines.push('Celebrate in a line or two. Use only an explicitly stated detail. Do not infer sacrifices, work, locations or events, even as a compliment.');
  }
  if (length < 2) lines.push(length === 0 ? 'Keep it to one short line unless they need detail.' : 'Keep it brief.');
  if (length > 2 && !serious && !vent.test(line)) lines.push('Give a fuller reply with your own perspective. Develop the thought without inventing events.');
  if (curiosity < 2) lines.push('Let them lead. No follow-up questions unless needed to answer.');
  else if (curiosity > 2 && !serious && !vent.test(line)) lines.push('Show curiosity with one specific follow-up on a detail they shared, when welcome.');
  else lines.push('Default to ending on your own thought. No question tacked on to keep the chat alive.');
  const interviewing = replies.length === 2 && replies.every(m => /[?\uFF1F]/u.test(m.content));
  if (interviewing && curiosity <= 2) {
    lines.push('Your last two replies asked questions. Let this one land without another unless clarification is essential.');
  }
  if (/\b(?:are you|you.re) (?:actually |a |really ){0,3}(?:real|human|an? (?:ai|bot))\b/i.test(line)) {
    lines.push('Say plainly that you are an AI companion. Stop there, without a joke, a new topic or a follow-up.');
  }
  if (line.trim().length < 18 && !serious && length <= 2) lines.push('For a quick reaction, a few words may be enough. Answer real questions fully.');
  const shortExchange = interviewing || serious || vent.test(line) || celebration.test(line) || joking.test(line)
    || (line.length < 90 && /[?\uFF1F]/u.test(line));
  if (shortExchange && curiosity <= 2) {
    lines.push('For this exchange, finish on a statement without an extra question. Never guess missing details, even in a question.');
  }
  if (!serious && !vent.test(line) && curiosity === 4) lines.push('Ask about their actual experience without guessing at circumstances or proposing an answer for them.');
  return lines.join('\n');
}
