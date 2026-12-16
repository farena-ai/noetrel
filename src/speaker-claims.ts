/** Conservative patterns for a single explicit statement. The original quotation is
 * the evidence. Never convert a report into an account identifier or a People card. */
export interface SpeakerClaim {
  target?: string;
  topic: string;
  value: string;
  single: boolean;
  relation?: boolean;
  retracts?: string;
}

export const normalName = (s: string) => s.normalize('NFKC').trim().toLowerCase();
const relationship = /^(?:(?:best|close|good|old) )?(?:friend|buddy|pal|sister|brother|sibling|mother|mom|father|dad|cousin|parent|partner|wife|husband|girlfriend|boyfriend|teammate|coworker|colleague|boss|roommate|neighbor)$/i;

export function speakerClaim(text: string): SpeakerClaim | undefined {
  if (text.length > 320 || /[?？\n`"“”<>]|\b(?:said|says|told|heard|quoted?|pretend|imagine|maybe|if|might|think|guess|allegedly|probably|suppose|password|secret|token|address|phone|email|ssn|account number)\b|https?:|@|\d{6,}/iu.test(text)) return;
  const body = text.trim().replace(/['’]/g, "'").replace(/^(?:actually|correction|no|sorry|update|remember(?: that)?|to clarify)[,:! ]+/i, '').replace(/[.!]+$/, '');
  if (/[.!;]|\b(?:and|but) (?:i|my|he|she|they)\b/i.test(body)) return;
  const result = (topic: string, value: string, single = true, target?: string): SpeakerClaim => ({
    topic: normalName(topic).replace(/^favourite /, 'favorite '),
    value: normalName(value).replace(/^(?:now |named |called )/, '').replace(/,? not .+$/, ''),
    single, target, relation: relationship.test(topic),
  });
  const change = /^([\p{L}][\p{L}'_-]{0,49}) is my (.+?), not my (.+)$/iu.exec(body);
  if (change && relationship.test(change[2]) && relationship.test(change[3])) {
    return { ...result(change[2], change[1], false), retracts: normalName(change[3]) };
  }
  const reverse = /^([\p{L}][\p{L}'_-]{0,49}) is my (.+)$/iu.exec(body);
  if (reverse && relationship.test(reverse[2])) return result(reverse[2], reverse[1], false);
  const self = /^my ([\p{L} \d'-]{1,50}?) (?:is|are|has become|goes by) (.+)$/iu.exec(body);
  if (self) {
    const topic = self[1].replace(/'s name$/i, '');
    if (/^(?:friend|sister|brother|mom|dad|partner|wife|husband)'s /i.test(topic)) return;
    return result(topic, self[2], !relationship.test(topic));
  }
  const name = /^(?:call me|i go by|i'm called) (.+)$/i.exec(body);
  if (name) return result('name', name[1]);
  const verb = /^(?:my (?:friend|brother|sister|coworker|buddy|partner) )?([\p{L}][\p{L}'_-]{0,49}) (bought|got|adopted|owns?|drives?|likes?|loves?|prefers?|plays?|lives? in|works? (?:at|as)|has|have) (.+)$/iu.exec(body);
  if (!verb || /^(?:he|she|they|we|you|it|who|someone|everyone|nobody|that|this|my|his|her|their)$/i.test(verb[1])) return;
  const topic = normalName(verb[2]).replace(/^has$/, 'have').replace(/^(\w+)s( |$)/, '$1$2');
  return result(topic, verb[3], /^(?:live in|work at|work as)$/.test(topic), /^i$/i.test(verb[1]) ? undefined : verb[1]);
}
