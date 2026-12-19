import { test } from 'node:test';
import assert from 'node:assert/strict';
import { digest } from '../src/preservation/vault.ts';
import { alternativeFilter, prepareAlternatives, prepareAlerts, prepareHeadlines } from '../src/preservation/collection.ts';

const now = Date.now(),
  scope = { agent: 'orange', profile: digest('home'), account: digest('user'), scope: digest('local') };
const rules = { ...scope, locations: ['Maple Bay'], signals: ['closure'], ageHours: 36 };
const id = digest('source'),
  revision = digest('snapshot');
const event = { id: digest('article'), published: now - 1000, title: 'Closure on the Maple Bay bridge' };
const entry = { ...scope, id, revision, observed: now, items: [event] };
const prepare = (items: (typeof event)[]) => prepareHeadlines(rules, [id], [{ ...entry, items }], now);
test('queries, publisher names and unrelated areas cannot qualify a story', () => {
  const unrelated = { ...event, title: 'A plain notebook', query: 'Closure Maple Bay', publisher: 'Maple Bay' };
  assert.equal(prepare([unrelated]).items.length, 0);
  assert.equal(prepare([{ ...event, title: 'Road closure near Maple Bayou' }]).items.length, 0);
  assert.equal(prepare([{ ...event, title: 'Maple Bay enclosure completed' }]).items.length, 0);
  assert.equal(prepare([event, event]).items.length, 1);
  assert(!JSON.stringify(prepare([event])).includes('Maple Bay'));
  assert.equal(prepare([{ ...event, published: now - 37 * 3600000 }]).items.length, 0);
  assert.equal(prepare([{ ...event, published: now + 1 }]).coverage?.reason, 'unverified');
});
test('source omissions never become a clean feed and strong account boundaries isolate every agent', () => {
  assert.equal(prepareHeadlines(rules, [id, digest('other')], [entry], now).coverage?.received, 1);
  assert.throws(() => prepareHeadlines(rules, [id], [entry, entry], now));
  for (const patch of [
    { scope: digest('room') },
    { account: digest('other') },
    { agent: 'blue' },
    { profile: digest('away') },
    { id: digest('other') },
  ]) {
    assert.throws(() => prepareHeadlines(rules, [id], [{ ...entry, ...patch }], now));
  }
  assert.equal(prepare(Array.from({ length: 41 }, (_, n) => ({ ...event, id: digest(String(n)) }))).coverage?.reason, 'partial');
  assert.equal(prepare([{ ...event, published: NaN }]).coverage?.reason, 'unverified');
  assert.throws(() => prepareHeadlines({ ...rules, signals: [''] }, [id], [entry], now));
});

test('explicitly separate headline sources retain provenance while gaps remain visible', () => {
  const r = prepareHeadlines(rules, [id, digest('missing')], [entry], now, true);
  assert.equal(r.coverage?.received, 1);
  assert.equal(r.items[0].source, id);
  assert.deepEqual(prepareHeadlines(rules, [id, digest('missing')], [entry], now).items, []);
});

test('visible summaries are opt-in and never leak through batch output', () => {
  const item = { ...event, title: 'Bridge closure', summary: 'Traffic around Maple Bay.' };
  const run = (summary: string) =>
    prepareHeadlines({ ...rules, includeSummaries: true }, [id], [{ ...entry, items: [{ ...item, summary }] }], now);
  assert.equal(prepare([item]).items.length, 0);
  assert.equal(run(item.summary).items.length, 1);
  assert(!JSON.stringify(run(item.summary)).includes('Maple'));
  assert.equal(run('Maple Bayou').items.length, 0);
  for (const text of ['<a href="Maple Bay">link</a>', 'https://example.invalid/Maple Bay', 'a'.repeat(4097)])
    assert.equal(run(text).coverage?.reason, 'unverified');
  assert.equal(prepare([event, { ...event, title: 'Different content' }]).coverage?.reason, 'unverified');
});

test('local alerts require real, verified time windows and a bound location', () => {
  const area = { ...scope, latitude: 0, longitude: 179.999, radiusMeters: 500 };
  const alert = {
    id: digest('traffic'),
    latitude: 0,
    longitude: -179.999,
    active: true,
    verified: true,
    beginTime: { time: now - 5000 },
    updateTime: { time: now - 1000 },
    endTime: { time: now + 5000 },
  };
  const run = (patch: Partial<typeof alert> = {}) => prepareAlerts(area, [id], [{ ...entry, items: [{ ...alert, ...patch }] }], now);
  assert.equal(run().items[0].expires, now + 5000);
  assert.equal(run().items[0].source, id);
  assert(!JSON.stringify(run()).includes('179.999'));
  for (const patch of [{ active: false }, { latitude: 1 }, { endTime: { time: now } }, { beginTime: { time: now + 1 } }]) {
    assert.deepEqual(run(patch).items, []);
    assert.equal(run(patch).coverage, undefined);
  }
  for (const patch of [{ verified: false }, { updateTime: { time: now + 1 } }, { latitude: 91 }, { endTime: { time: now - 9999 } }])
    assert.equal(run(patch).coverage?.reason, 'unverified');
  for (const updateTime of [null, {}, true, now / 1000, String(now), { time: 0 }, { time: 'now' }])
    assert.equal(prepareAlerts(area, [id], [{ ...entry, items: [{ ...alert, updateTime }] }], now).coverage?.received, 0);
  for (const patch of [{ agent: 'other' }, { account: digest('other') }, { scope: digest('elsewhere') }, { profile: digest('foreign') }])
    assert.throws(() => prepareAlerts(area, [id], [{ ...entry, ...patch, items: [alert] }], now));
  assert.throws(() => prepareAlerts({ ...area, radiusMeters: 0 }, [id], [], now));
});

test('provisional alerts are review-only, scoped and distinct from automated results', async () => {
  const { provisionalAlerts } = await import('../src/preservation/collection.ts');
  const area = { ...scope, latitude: 40, longitude: -100, radiusMeters: 500 };
  const alert = { id: digest('road'), latitude: 40, longitude: -100, active: true, verified: false, beginTime: now - 5000, updateTime: now - 1000, endTime: now + 5000 };
  const input = [{ ...entry, items: [alert, alert] }];
  const outside = { ...alert, inScope: false };
  assert.deepEqual(provisionalAlerts(area, [id], [{ ...entry, items: [outside] }], now), []);
  assert.equal(prepareAlerts(area, [id], [{ ...entry, items: [{ ...outside, verified: true }] }], now).items.length, 0);
  assert.deepEqual(provisionalAlerts(area, [id], [{ ...entry, items: [{ ...alert, inScope: true, latitude: 0 }] }], now), []);
  const rows = provisionalAlerts(area, [id], input, now);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], { id: alert.id, source: id, expires: alert.endTime, automation: false, delivery: false });
  assert.equal(prepareAlerts(area, [id], input, now).items.length, 0);
  for (const change of [{ active: false }, { verified: true }, { latitude: 0 }, { updateTime: now + 1 }, { endTime: now }])
    assert.deepEqual(provisionalAlerts(area, [id], [{ ...entry, items: [{ ...alert, ...change }] }], now), []);
  assert.throws(() => provisionalAlerts(area, [id], [{ ...input[0], account: digest('foreign') }], now));
  assert.deepEqual(provisionalAlerts(area, [id], [{ ...entry, items: [alert, { ...alert, verified: true }] }], now), []);
});

test('event cache separates rooms and authors, ignores repeated input and expires from observation', async () => {
  const { eventCache } = await import('../src/preservation/collection.ts');
  const a = { id: digest('a'), subject: digest('person'), audience: digest('room'), at: now - 1, revision };
  const b = { ...a, id: digest('b') };
  const c = { ...a, audience: digest('elsewhere') };
  const read = (items: typeof a[]) => eventCache(scope, { ...scope, observed: now, items }, now + 5000);
  assert.deepEqual(read([a, b, a, c]), read([c, b, a]));
  assert.equal(read([a, b, c]).length, 2);
  assert.equal(read([a])[0].expires, now + 900000);
  assert.notEqual(read([a])[0].revision, read([{ ...a, revision: digest('edited') }])[0].revision);
  assert.throws(() => read([a, { ...a, revision: digest('conflict') }]));
  assert.throws(() => read([{ ...a, at: now + 1 }]));
  assert.throws(() => eventCache(scope, { ...scope, observed: now, items: [a] }, now + 900000));
  assert.throws(() => eventCache(scope, { ...scope, agent: 'other', observed: now, items: [a] }, now));
});


test('substitute headlines require a fresh, public, original post with both a place and a signal', () => {
  const policy = { original: digest('missing'), filter: alternativeFilter(rules) };
  const article = {
    id: event.id,
    published: event.published,
    text: event.title,
    original: true,
    sensitive: false,
    visibility: 'public',
  };
  const run = (item: typeof article) => prepareAlternatives(rules, policy, [id], [{ ...entry, items: [item] }], now);
  const x = run(article);
  assert.equal(x.items.length, 1);
  assert.equal(x.items[0].expires, event.published + 36 * 3600000);
  assert.ok(!JSON.stringify(x).includes('Maple Bay'));
  for (const changes of [
    { text: 'Road closure' },
    { text: 'Maple Bay' },
    { original: false },
    { sensitive: true },
    { visibility: 'private' },
    { text: 'Closure https://example.org/Maple-Bay' },
    { text: 'Closure <span>Maple Bay</span>' },
    { published: now - 36 * 3600000 },
  ]) {
    assert.equal(run({ ...article, ...changes }).items.length, 0);
  }
  assert.throws(() => prepareAlternatives({ ...rules, signals: ['detour'] }, policy, [id], [], now));
  assert.throws(() => prepareAlternatives(rules, { ...policy, original: id }, [id], [], now));
  assert.throws(() => prepareAlternatives(rules, policy, [id], [{ ...entry, agent: 'violet', items: [article] }], now));
  const next = digest('second');
  const both = prepareAlternatives(
    rules,
    policy,
    [id, next],
    [
      { ...entry, items: [article] },
      { ...entry, id: next, items: [article] },
    ],
    now,
  );
  assert.equal(both.items.length, 1);
  assert.equal(both.receipts?.length, 2);
  assert.throws(() =>
    prepareAlternatives(
      rules,
      policy,
      [id, next],
      [
        { ...entry, items: [article] },
        { ...entry, id: next, items: [{ ...article, text: 'Changed' }] },
      ],
      now,
    ),
  );
});
