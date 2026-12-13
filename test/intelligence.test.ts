import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanIntelligence, recordAnalysis, analysisLog, watching } from '../src/intelligence.ts';
import { mediaKind, embedPictures, fetchAttachment, BackgroundQueue } from '../src/bridges/discord-perception.ts';

test('room observation requires explicit channel and expires when disabled', () => {
  const config = cleanIntelligence({ channels: '101, 202, 101, invalid', awareness: 'media', cacheMinutes: 999999 });
  assert.deepEqual(config.channels, ['101', '202']);
  assert.ok(watching(config, '101'));
  assert.ok(!watching(config, '102'));
  assert.ok(!watching(cleanIntelligence({ channels: '101' }), '101'));
  assert.ok(!watching(cleanIntelligence({ awareness: 'media' }), '101'));
  assert.ok(config.cacheMinutes <= 60);
  assert.equal(cleanIntelligence({ routing: 'no' }).routing, true);
});
test('analysis history bounded and isolated', () => {
  const a = {},
    b = {};
  for (let i = 0; i < 99; i++) recordAnalysis(a, 'video', 'partial', String(i));
  assert.ok(analysisLog(a).length <= 50);
  assert.equal(analysisLog(b).length, 0);
  assert.equal(analysisLog(a)[0].detail, '98');
});
test('screenshot search and embeds exclude arbitrary web URLs', () => {
  assert.equal(mediaKind('what was on that screenshot?'), 'image');
  assert.equal(mediaKind('that PDF?'), 'document');
  assert.equal(
    embedPictures([{ image: { url: 'https://localhost/a.png' } }, { image: { url: 'https://cdn.discordapp.com/attachments/1/2/a.png' } }]).length,
    1,
  );
});
test('expired attachment refreshes once, enforces byte limit', async () => {
  let calls = 0;
  const fetcher = async (url: string) => {
    calls++;
    return url === 'old' ? new Response(null, { status: 403 }) : new Response('ok');
  };
  assert.equal((await fetchAttachment('old', 2, async () => 'fresh', fetcher)).toString(), 'ok');
  assert.equal(calls, 2);
  await assert.rejects(fetchAttachment('fresh', 1, async () => undefined, fetcher));
  await assert.rejects(fetchAttachment('old', 8, async () => undefined, fetcher));
});
test('queue serializes background reads, forgets deleted work', async () => {
  const q = new BackgroundQueue();
  const got: number[] = [];
  q.add('1', async () => {
    got.push(1);
  });
  q.add('2', async () => {
    got.push(2);
  });
  q.cancel('2');
  await q.idle();
  assert.deepEqual(got, [1]);
});
