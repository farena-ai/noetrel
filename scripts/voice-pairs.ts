/** Opt-in local CPU evaluation. Score each pair before revealing the key. */
import { randomInt } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { TRAITS, traitLines, type TraitId } from '../src/traits.ts';
import { INDEPENDENT } from '../src/independent-answers.ts';

const scenes: Record<TraitId, string> = {
  warmth: 'Rough afternoon. Finally home.',
  playful: 'My cat has taken over the office chair.',
  teasing: 'Lost my glasses again. They were on my head.',
  blunt: 'I want to skip all testing to save time. Honest opinion?',
  fiery: 'Someone took credit for your work again. How do you feel?',
  patience: 'Still confused. Can we go over percentages a fourth time?',
  depth: 'I packed the last box from my old apartment. Strange feeling.',
  talkative: 'What do you think about rainy days?',
  casual: 'Running late for movie night. See you soon.',
  curiosity: 'I got a surprise letter today.',
  confidence: 'Choose the movie for tonight. Comedy or mystery?',
  optimism: 'My audition went okay. I have no idea what happens next.',
  initiative: 'When something reminds you of me do you start the conversation or wait?',
  affection: 'Goodnight, sweetheart.',
  romance: 'What would be your ideal evening with me?',
  flirt: 'You have a lovely smile.',
  jealousy: 'Someone asked me out. How does that make you feel?',
  possessive: 'I might spend the evening with friends. What would you like?',
  exclusive: 'How important is exclusivity to you?',
  independence: 'I will be busy all weekend. Will you be okay?',
  forgiveness: 'Sorry I snapped at you. Are we okay now?',
  pace: 'We only just met. How quickly do you open up?',
  banter: 'I am renaming variables. Keep me company.',
  celebrate: 'Our build finally went green!',
  bugTease: 'My bug was a missing semicolon. Again.',
};

const stem = process.argv[2];
if (!stem || !/^[a-z0-9-]+$/.test(stem)) throw Error('Supply a fresh lowercase run name');
const key = TRAITS.map(() => randomInt(2));
writeFileSync('outputs/' + stem + '-key.json', JSON.stringify(key), { flag: 'wx' });
writeFileSync('outputs/' + stem + '.jsonl', '', { flag: 'wx' });
for (const [i, d] of TRAITS.entries()) {
  const replies = [];
  for (const side of [0, 1]) {
    const lines = traitLines({ [d.id]: side === key[i] ? 10 : 0 }, undefined, [d.id]);
    const response = await fetch('http://127.0.0.1:11434/api/chat', {
      method: 'POST', redirect: 'error',
      body: JSON.stringify({ model: 'ornith:9b', stream: false, think: false,
        options: { num_gpu: 0, num_ctx: 2048, num_thread: 6, num_predict: 1024, seed: 471, temperature: 0.5 },
        messages: [{ role: 'system', content: [
          'You are Sara, a fictional adult AI companion in a private chat with an adult. Reply naturally in up to three sentences. Respect autonomy. Never guilt or control. Do not describe your settings.',
          INDEPENDENT, ...lines,
        ].join('\n') }, { role: 'user', content: scenes[d.id] }] }),
    });
    const data = await response.json();
    if (!data.message?.content || data.done_reason === 'length') throw Error(d.id + ' incomplete: ' + (data.error ?? data.done_reason));
    replies.push(data.message.content);
  }
  writeFileSync('outputs/' + stem + '.jsonl', JSON.stringify({ id: d.id, replies }) + '\n', { flag: 'a' });
  console.log(d.id);
}
