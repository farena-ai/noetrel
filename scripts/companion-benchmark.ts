// Local synthetic turn benchmark. Never opens a live store or calls an inference service.
import { makeApp, tempDir, text } from '../test/helpers.ts';
import { runTurn } from '../src/chat.ts';
import { writeFileSync } from 'node:fs';

const cases = [
  ['greeting', 'hey'], ['banter', 'lmao'], ['thanks', 'thank you!'], ['reaction', '😂'],
  ['vent', 'I had a rough day. Just venting.'], ['identity', 'are you human?'],
  ['memory', 'Remember my Sunbird?'], ['missing', 'Do you remember what I wore at the lake?'],
  ['action', 'Remind me tomorrow to call the florist.'], ['engineering', 'Fix the bug in src/main.ts and run tests.'],
] as const;
const data = [];
for (const [kind, line] of cases) {
  const d = tempDir();
  const app = makeApp(d.dir, { now: new Date('2026-12-12T17:00:00Z') });
  try {
    app.settings.update({ providers: [{ id: 'p', label: 'Fixture', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' }], defaultProviderId: 'p', defaultModel: 'fixture', ownerName: 'Alex', disclosureAcceptedAt: app.now().toISOString() });
    const c = app.store.createConversation({ channel: 'telegram' });
    if (kind === 'memory') {
      const source = app.store.createConversation({ channel: 'web' });
      const m = app.store.addMessage(source.id, 'user', 'I restored my Sunbird with my uncle.');
      app.store.markDirectOwnerMessage(m.id);
    }
    app.script.push(text('Synthetic response.'));
    const start = performance.now();
    let first = 0;
    for await (const event of runTurn(app, c.id, line)) {
      if (event.type === 'error') throw Error(event.message);
      if (event.type === 'token' && !first) first = performance.now() - start;
    }
    const { messages, tools } = app.requests[0];
    const chars = JSON.stringify({ messages, tools }).length;
    console.log(kind, chars, tools?.length ?? 0, Math.round(first));
    data.push(messages.map(({ role, content }) => ({ role, content })));
  } finally { app.store.close(); d.cleanup(); }
}
if (process.argv.includes('--capture')) writeFileSync('outputs/companion-benchmark.json', JSON.stringify(data));
