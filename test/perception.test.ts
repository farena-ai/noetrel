import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { makeBigPdf } from '../scripts/make-big-pdf.ts';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lookAtVideo, takeSharedFiles, videoTools } from '../src/bridges/chat-files.ts';
import { conversationFiles, takeIncoming } from '../src/bridges/media.ts';
import { makeTestPicture } from '../src/bridges/test-picture.ts';
import { makeApp, tempDir, text } from './helpers.ts';

function setup(t: TestContext) {
  const { dir, cleanup } = tempDir();
  const app = makeApp(dir, { now: new Date('2026-12-01T12:00:00Z') });
  app.settings.update({ providers: [{ id: 'p', label: 'P', kind: 'openai-compatible', baseUrl: 'http://x' }], defaultProviderId: 'p', defaultModel: 'm', timeZone: 'UTC' });
  const conv = app.store.createConversation({ title: 'test' });
  t.after(() => { app.store.close(); cleanup(); });
  return { app, conv };
}
const ctx = { who: 'person', name: 'Alex', othersPhotos: true, chatKey: 'room', senderId: '42', bridge: 'discord', place: 'room', adult: false } as const;

test('searches past the old reader ceiling and marks excerpts as incomplete', async (t) => {
  const { app } = setup(t);
  const r = await takeSharedFiles(app, { ...ctx, query: 'when does juniper bloom?' }, [{ name: 'notes.txt', get: async () => Buffer.from('a paragraph.\n\n'.repeat(18000) + 'Juniper blooms in spring.') }]);
  assert.match(r.readOnce, /Juniper blooms in spring/);
  assert.match(r.readOnce, /excerpt/i);
  assert.ok(!r.said.includes('Juniper'));
  assert.ok(r.readOnce.length < 32000);
});

test('long video includes scene changes, timestamps and multiple sound chunks', async (t) => {
  const { app } = setup(t);
  const orig = { ...videoTools };
  t.after(() => { Object.assign(videoTools, orig); });
  videoTools.ffmpeg = () => 'fake';
  videoTools.run = async (_, args) => {
    assert.ok(args.includes('-protocol_whitelist'));
    if (args.includes('-frames:v')) writeFileSync(args.at(-1)!, makeTestPicture());
    else if (args.includes('wav')) writeFileSync(args.at(-1)!, Buffer.from('RIFF1234WAVE' + '0'.repeat(80)));
    else if (args.includes('null')) return { code: 0, stderr: 'pts_time:18.5 ' };
    else return { code: 1, stderr: 'Duration: 00:10:00.00\nStream #0:0: Video: h264\nStream #0:1: Audio: aac' };
    return { code: 0, stderr: '' };
  };
  app.settings.update({ voice: { stt: 'local' } } as never);
  app.voice = { transcribe: async () => 'hello' } as never;
  const r = await lookAtVideo(app, 'clip.mp4', Buffer.alloc(8));
  assert.ok(r.frames.length > 4);
  assert.ok(r.frames.some(f => f.label?.includes('0:18')));
  assert.match(r.words ?? '', /5:00.*hello/);
  const at=await lookAtVideo(app,'clip.mp4',Buffer.alloc(8),false,undefined,'What happened at 2:34?');
  assert.ok(at.frames.some(f=>f.label?.includes('2:34')));
  assert.match(at.words??'',/2:29.*hello/);
});

test('revocation during the first attachment stops the rest of the batch',async t=>{
  const {app}=setup(t);
  let allowed=true;
  let downloads=0;
  const f={name:'a.txt',get:async()=>{allowed=false;downloads++;return Buffer.from('one');}};
  await takeSharedFiles(app,{...ctx,passive:true,current:()=>allowed},[f,f]);
  assert.equal(downloads,1);
});

test('passive images have no upload or retained identifiers and still enforce safety', async (t) => {
  const { app, conv } = setup(t);
  const f = { bytes: makeTestPicture(), name: 'sample.png', ref: 'abc' };
  app.script.push(text('LABEL: document\nDESCRIPTION: Green screen reads "OK".'), text('LABEL: minor\nDESCRIPTION: -'));
  const r = await takeIncoming(app, conv, { ...ctx, passive: true }, [f]);
  assert.match(r.described, /\| Photo from Alex.*Green screen/);
  assert.deepEqual(r.othersPhotos, []);
  assert.equal(existsSync(join(app.dataDir, 'uploads')), false);
  const blocked = await takeIncoming(app, conv, { ...ctx, passive: true }, [f]);
  assert.equal(blocked.blocked?.why, 'minor');
  assert.ok(conversationFiles(app, conv.id).every(row => !row.name && !row.uploadId && !row.platformRef));
});

test('cache requires fresh matching bytes in the same room, sender and privacy context', async (t) => {
  const { app } = setup(t);
  const orig = { ...videoTools };
  t.after(() => { Object.assign(videoTools, orig); });
  videoTools.ffmpeg = () => 'fake';
  videoTools.run = async (_, args) => {
    if (args.includes('wav')) writeFileSync(args.at(-1)!, Buffer.from('RIFF1234WAVE' + '0'.repeat(80)));
    else return { code: 1, stderr: 'Duration: 00:00:10.00\nStream #0:1: Audio: aac' };
    return { code: 0, stderr: '' };
  };
  app.settings.update({ voice: { stt: 'local' } } as never);
  let calls = 0;
  app.voice = { transcribe: async () => 'heard' + ++calls } as never;
  const common = { ...ctx, scope: 'discord:1', private: false };
  const run = (patch = {}, bytes = 'source') => takeSharedFiles(app, { ...common, ...patch }, [{ name: 'clip.wav', get: async () => Buffer.from(bytes) }]);
  assert.match((await run()).readOnce, /heard1/);
  assert.match((await run()).readOnce, /heard1/);
  assert.match((await run({ senderId: '43' })).readOnce, /heard2/);
  assert.match((await run({ scope: 'discord:2' })).readOnce, /heard3/);
  assert.match((await run({ private: true })).readOnce, /heard4/);
  assert.match((await run({ passive: true })).readOnce, /heard5/);
  assert.match((await run({}, 'different')).readOnce, /heard6/);
  app.now().setMinutes(app.now().getMinutes() + 3);
  app.settings.update({ intelligence: { cacheMinutes: 2 } } as never);
  assert.match((await run()).readOnce, /heard7/);
  app.now().setHours(app.now().getHours() + 2);
  assert.match((await run()).readOnce, /heard8/);
  app.settings.update({ intelligence: { cacheMinutes: 0 } } as never);
  assert.match((await run()).readOnce, /heard9/);
});

test('visual cache preserves attribution and fails closed for unlabelled results', async (t) => {
  const { app, conv } = setup(t);
  const f = { bytes: makeTestPicture(), name: 'sample.png', ref: '123' };
  app.script.push(text('LABEL: ok\nDESCRIPTION: Blue on white.'), text('unsure'));
  for (let i = 0; i < 2; i++) assert.match((await takeIncoming(app, conv, ctx, [f])).described, /Blue on white/);
  assert.equal(app.requests.length, 1);
  const other = await takeIncoming(app, conv, { ...ctx, senderId: '2' }, [f]);
  assert.equal(other.described, '');
  assert.ok(other.refused.length);
});

test('no description reuse in direct messages', async (t) => {
  const { app, conv } = setup(t);
  app.script.push(text('LABEL: ok\nDESCRIPTION: Blue.'), text('LABEL: ok\nDESCRIPTION: White.'));
  for (const color of ['Blue', 'White']) {
    const r = await takeIncoming(app, conv, { ...ctx, place: 'owner-dm' }, [{ bytes: makeTestPicture() }]);
    assert.match(r.described, new RegExp(color));
  }
});

test('mixed PDFs retain text and distribute scan samples, respecting permission', async (t) => {
  const { app } = setup(t);
  const path = join(app.dataDir, 'mixed.pdf');
  makeBigPdf(path, { pages: 20, scanned: 10 });
  const f = { name: 'mixed.pdf', get: async () => readFileSync(path) };
  const on = await takeSharedFiles(app, ctx, [f]);
  assert.match(on.readOnce, /8 of 10 available scanned pages/);
  assert.match(on.readOnce, /The text of/);
  assert.equal(on.frames.length, 8);
  const off = await takeSharedFiles(app, { ...ctx, othersPhotos: false }, [f]);
  assert.equal(off.frames.length, 0);
  assert.match(off.readOnce, /pictures disabled/);
});

test('only delivered samples support frame, spoken interval and scanned page claims', async t => {
  const { app } = setup(t);
  const { correctCoverage, coverageNote } = await import('../src/bridges/coverage.ts');
  const evidence = [
    { kind: 'video' as const, frames: [12, 90], pages: [], ranges: [[0, 60] as [number, number]], partial: true, text: true, expected: 4 },
    { kind: 'document' as const, frames: [], pages: [3], ranges: [], partial: true, text: true, expected: 6 },
  ];
  for (const claim of ['I saw the train at 1:30.', 'At 0:12 the frame shows a train.', 'On page 3 it says red.', 'At 0:30 the speaker says hello.']) {
    assert.equal(correctCoverage(claim, evidence), claim);
  }
  for (const claim of ['I watched the entire video.', 'I heard every word.', 'I saw the train at 0:30.', 'On page 7 it says blue.', 'At 1:30 the speaker says hello.', 'I read the whole document.']) {
    assert.notEqual(correctCoverage(claim, evidence), claim, claim);
  }
  assert.match(coverageNote(evidence), /2\/4/);
  const failed = await takeSharedFiles(app, { ...ctx, diagnostics: true }, [{ name: 'hidden.mp4', get: async () => { throw Error('gone'); } }]);
  assert.match(coverageNote(failed.coverage!), /failed/);
  assert.doesNotMatch(coverageNote(failed.coverage!), /hidden|gone/);
  assert.notEqual(correctCoverage('I saw the train at 0:12.', failed.coverage!), 'I saw the train at 0:12.');
});

test('failed visual analysis cannot turn a decoded sample into a delivered frame', async t => {
  const { app, conv } = setup(t);
  const { coverageOf } = await import('../src/bridges/coverage.ts');
  const evidence = { kind: 'video' as const, frames: [], pages: [], ranges: [], partial: false, text: false, expected: 1 };
  const frame = { bytes: Buffer.from('invalid'), name: 'bad.jpg', mime: 'image/jpeg', sample: { evidence, index: 30 } };
  await takeIncoming(app, conv, ctx, [frame]);
  assert.deepEqual(coverageOf([evidence], []).at(0)?.frames, []);
  assert.equal(coverageOf([evidence], []).at(0)?.partial, true);
});

test('coverage reaches the model and revises unsupported claims before persistence', async t => {
  const { app } = setup(t);
  const { runTurn } = await import('../src/chat.ts');
  const conv = app.store.createConversation({ channel: 'telegram' });
  const { coverageOf } = await import('../src/bridges/coverage.ts');
  const evidence = { kind: 'video' as const, frames: [], pages: [], ranges: [], text: false, partial: false, expected: 1, direct: [{ id: 'private-upload', index: 42 }] };
  assert.deepEqual(coverageOf([evidence], ['private-upload'])[0].frames, [42]);
  assert.deepEqual(coverageOf([evidence], [])[0].frames, []);
  app.script.push(text('I watched the entire video. I saw a rocket at 0:42.'));
  let final = '';
  for await (const ev of runTurn(app, conv.id, 'Describe this clip.', undefined, { attachmentCoverage: [evidence] })) {
    if (ev.type === 'error') assert.fail(ev.message);
    if (ev.type === 'replace') final = ev.text;
  }
  assert.match(app.requests.at(-1)!.messages[0].content, /video failed 0\/1/);
  assert.match(final, /verify/);
  assert.doesNotMatch(JSON.stringify(app.store.messages(conv.id)), /rocket|private-upload|entire video/);
});

test('real extracted PDF scan indices survive selection and never become text-only citations', async t => {
  const { app } = setup(t);
  const path = join(app.dataDir, 'scanned.pdf');
  makeBigPdf(path, { pages: 20, scanned: 10 });
  const batch = await takeSharedFiles(app, ctx, [{ name: 'fake page 900.pdf', get: async () => readFileSync(path) }]);
  assert.equal(batch.coverage![0].expected, 10);
  assert.ok(batch.frames.every(f => f.sample && f.sample.index > 0 && f.sample.index <= 20));
  assert.deepEqual(batch.coverage![0].pages, []);
});
