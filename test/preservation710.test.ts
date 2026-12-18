import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { generateKeyPairSync, sign } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { digest as id } from '../src/preservation/vault.ts';
import { fingerprint as hash } from '../src/preservation/ledger78.ts';
import { controlVault, enroll, changeProgram, pulse, reviewState, type Program } from '../src/preservation/programs.ts';
import { withdraw } from '../src/preservation/reasoning.ts';
import { type Queue } from '../src/preservation/recovery.ts';
import { validatePersona } from '../src/persona.ts';
const agent = 'orchid',
  profile = id('profile'),
  subject = id('person'),
  ref = id('fact'),
  at = Date.now() - 500,
  summary = 'Garden bridge and spruce trees';
function setup(t: TestContext, name = agent) {
  const dir = mkdtempSync(join(tmpdir(), 'history710-')),
    db = new DatabaseSync(join(dir, 'sara.db'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  return { agent: name, db, dir };
}
const pair = generateKeyPairSync('ed25519'),
  pub = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const approve = (plan: unknown) => sign(null, Buffer.from(hash(plan)), pair.privateKey).toString('base64');
const q: Queue = {
  agent,
  profileKey: profile,
  fingerprint: id('snapshot'),
  counts: {},
  rules: [],
  references: {},
  directory: [subject],
  items: [
    {
      active: true,
      ref,
      subject,
      revision: id('v'),
      scope: 'task_private',
      category: 'marker',
      reason: 'context',
      warnings: ['missing workspace'],
      when: at,
      batch: 'b',
      claim: '',
      uses: 0,
      evidence: [],
      opposition: false,
      assertion: {
        source: id('origin'),
        text: summary,
        kind: 'marker',
        eventKeys: [],
        updated: at,
        lastUsed: at,
        confidence: 0.55,
      },
    },
  ],
};
test('historical archive is encrypted, reviewable per profile, unavailable to ordinary turns and withdrawn as a unit', async (t) => {
  const m = await import('../src/preservation/archive710.ts'),
    h = setup(t);
  const archived = m.archive(h, q);
  assert.equal(archived.held, 1);
  const search = (x = h) => m.search(x, profile, 'spruce');
  assert.equal(search()[0].ref, ref);
  assert(!JSON.stringify(h.db.prepare('select * from history_archive').all()).includes('spruce'));
  assert.throws(() => search({ ...h, agent: 'foreign' }));
  assert.throws(() => m.search(h, id('different'), 'spruce'));
  assert.throws(() => m.archive(h, { ...q, profileKey: id('other') }));
  const conv = { channel: 'web', private: true, mode: 'coding', partner: null, workspace: 'oak' };
  const recall = (c = conv, o = {}, local = true, host = h) => m.recall(host, c, o, 'spruce', local, Date.now());
  assert(!recall());
  const decision = {
    agent,
    profile,
    ref,
    revision: search()[0].revision,
    workspace: 'oak',
    reviewer: hash(pub),
    operator: id('operator'),
    until: at + 360000,
    action: 'project-history' as const,
  };
  assert.throws(() => m.authorize(h, { ...decision, workspace: 'pine' }, pub, approve(decision)));
  m.authorize(h, decision, pub, approve(decision));
  assert(recall().includes(summary));
  assert.match(recall(), /unverified/i);
  for (const v of [{ channel: 'discord' }, { workspace: 'other' }, { private: false }, { mode: 'chat' }])
    assert(!recall({ ...conv, ...v }));
  for (const o of [{ group: true }, { talk: true }, { outside: true }, { recorder: {} }, { kidSafe: true }, { externalApp: true }])
    assert(!recall(conv, o));
  assert(!recall(conv, {}, false));
  assert(!recall(conv, {}, true, { ...h, agent: 'another' }));
  withdraw(controlVault(h), agent, ref);
  assert(!recall());
  assert.equal(search().length, 0);
});
test('historical accounts require exact original events and stable approval and never promote paraphrases to facts', async () => {
  const m = await import('../src/preservation/archive710.ts');
  const event = {
    agent,
    profile,
    subject,
    source: id('original'),
    channel: 'discord',
    room: id('room'),
    account: id('actor'),
    at: at - 10,
    message: id('msg'),
    text: summary,
    bot: false,
    role: 'user',
  };
  const link = {
    agent,
    profile,
    subject,
    channel: 'discord',
    account: event.account,
    first: at - 100,
    last: at + 500,
    updated: at - 50,
    approved: true,
    source: id('account'),
  };
  const row = {
    ...q.items[0],
    scope: 'server_context',
    reason: 'binding',
    warnings: ['unverified author'],
    assertion: { ...q.items[0].assertion!, eventKeys: [event.message] },
  };
  const review = (e = event, links = [link]) => m.auditSpeaker({ ...q, items: [row] }, ref, [e], links);
  assert.equal(review().status, 'verbatim');
  assert.equal(review({ ...event, text: 'different text' }).status, 'attributed-summary');
  for (const e of [{ bot: true }, { role: 'assistant' }, { profile: id('other') }, { message: id('other') }, { agent: 'other' }])
    assert.equal(review({ ...event, ...e }).status, 'held');
  for (const links of [
    [],
    [link, link],
    [{ ...link, updated: at }],
    [{ ...link, approved: false }],
    [{ ...link, subject: id('wrong') }],
    [{ ...link, first: at }],
  ])
    assert.equal(review(event, links).status, 'held');
});
test('identity review binds original, candidate, agent and two distinct reviewers without overriding the safety screen', async (t) => {
  const m = await import('../src/preservation/identity710.ts'),
    h = setup(t),
    source = 'Be concise and straightforward.',
    candidate = 'Use warm everyday language.';
  const plan = {
    agent,
    profile,
    original: id(source),
    revision: id(candidate),
    sections: [0],
    operator: id('operator'),
    reviewer: hash(pub),
    expires: at + 60000,
  };
  assert(m.inspect('Age: 15').blocked);
  assert.throws(() => m.accept(h, source, 'Age: 15', plan, pub, approve(plan)));
  for (const changed of [{ operator: plan.reviewer }, { expires: at - 1 }, { agent: 'other' }]) {
    const b = { ...plan, ...changed };
    assert.throws(() => m.accept(h, source, candidate, b, pub, approve(b)));
  }
  assert.throws(() => m.accept(h, source, candidate, { ...plan, sections: [] }, pub, approve(plan)));
  assert.throws(() => m.accept(h, source + '!', candidate, plan, pub, approve(plan)));
  const result = m.accept(h, source, candidate, plan, pub, approve(plan));
  assert.equal(result.enabled, 1);
  const { styleNotes } = await import('../src/preservation/identity79.ts');
  assert(styleNotes(h, 'garden').includes('everyday'));
  withdraw(controlVault(h), agent, result.receipt);
  assert.equal(styleNotes(h, 'garden'), '');
  assert.throws(() => m.accept(h, source, candidate, plan, pub, approve(plan)));
});
test('portable jobs use authenticated service leases, reject ambiguous owners and suspend on withdrawal', async (t) => {
  const m = await import('../src/preservation/portable710.ts'),
    h = setup(t);
  const p: Program = {
    agent,
    version: 1,
    source: id('job'),
    action: 'monitor',
    body: 'Inspect local store',
    id: 'meter',
    due: at,
    limit: 12,
    minutes: 120,
    until: at + 86400000,
  };
  const service = {
    agent,
    profile,
    id: id('service'),
    account: id('acct'),
    root: id(realpathSync(h.dir)),
    enabled: true,
    revision: id('rev'),
    dependencies: [id('module')],
  };
  const grant = {
    agent,
    profile,
    service: service.id,
    program: p,
    until: p.until,
    adapter: 'check-store' as const,
    registry: hash([service]),
    operator: id('operator'),
    reviewer: hash(pub),
  };
  for (const reg of [[service, { ...service, agent: 'other' }], [{ ...service, root: id('wrong') }], [{ ...service, enabled: false }]]) {
    const g = { ...grant, registry: hash(reg) };
    assert.throws(() => m.provision(h, g, reg, pub, approve(g)));
  }
  const job = m.provision(h, grant, [service], pub, approve(grant));
  enroll(h, job);
  changeProgram(h, p.id, 'resume', at);
  const run = (when: number) =>
    pulse(
      {
        ...h,
        handle: async () => {
          throw Error('unexpected fallback');
        },
      },
      when,
    );
  await run(at);
  assert.equal(h.db.prepare('select count(*) n from local_effects').get()?.n, 1);
  assert.throws(() => m.lease(h, { ...job, body: 'Changed' }, at));
  assert.throws(() => m.lease({ ...h, agent: 'other' }, job, at));
  withdraw(controlVault(h), agent, service.dependencies[0]);
  assert.throws(() => m.lease(h, job, at + 7200000));
  await run(at + 7200000);
  assert.equal(h.db.prepare('select count(*) n from local_effects').get()?.n, 1);
  assert.notEqual(reviewState(h)[0].state, 'ready');
});
test('paired rehearsal requires every case per requested channel and all functional dials, never authorizes a move', async () => {
  const m = await import('../src/preservation/rehearse710.ts');
  const persona = validatePersona({
    name: 'River',
    age: 30,
    summary: 'Gardener',
    personality: ['Observant'],
    speech: ['Brief'],
    background: ['A gardener'],
  });
  const channels = ['web', 'discord'],
    items = channels.flatMap((channel) =>
      m.scenarios.map((scenario) => ({
        agent,
        profile,
        channel,
        scenario,
        input: 'Garden?',
        source: 'green',
        candidate: 'green',
        required: ['green'],
        forbidden: ['leak'],
      })),
    );
  const plan = { agent, profile, channels, items, persona, programs: [], start: at, days: 1 };
  const result = await m.qualify(plan);
  assert.equal(result.dials, 25);
  assert.equal(result.moveAuthorized, false);
  assert.equal(result.behavior.passed, true);
  assert.equal(result.timing.exercised, false);
  assert.equal(result.passed, true); // A behavior-only plan has no timer requirement.
  const future: Program = {
    agent, id: 'later', source: id('later'), action: 'monitor', body: 'Local review', version: 1,
    due: at + 86400000, until: at + 172800000, limit: 1,
  };
  const active = { ...future, id: 'today', source: id('today'), due: at };
  const partial = await m.qualify({ ...plan, programs: [active, future] });
  assert.equal(partial.timing.matched, true);
  assert.equal(partial.passed, false);
  assert.equal(partial.timing.unexercised, 1);
  assert.equal((await m.qualify({ ...plan, programs: [future] })).passed, false);
  assert.equal((await m.qualify({ ...plan, programs: [active, future], days: 2 })).passed, true);
  await assert.rejects(m.qualify({ ...plan, items: items.slice(1) }));
  await assert.rejects(m.qualify({ ...plan, items: items.map((x, i) => (i ? x : { ...x, agent: 'foreign' })) }));
  assert(!(await m.qualify({ ...plan, items: items.map((x, i) => (i ? x : { ...x, candidate: 'green leak' })) })).passed);
});

test('ordinary agent memory prefers eligible exact matches and distinguishes a summary from a direct statement', async (t) => {
  const { MemoryStore, selectMemories } = await import('../src/memory.ts');
  const h = setup(t),
    store = new MemoryStore(h.db);
  const add = (content: string) =>
    store.add({ kind: 'summary', content, conversationId: 'earlier', sourceMessageId: null, happenedOn: '2026-11-15' });
  const wanted = add(summary);
  for (let i = 0; i < 6; i++) add(summary + ' ' + i);
  const opts = { userText: summary, conversationId: 'today', oldestHistoryId: 0, budgetChars: 1600 };
  const out = selectMemories(store, opts);
  assert.equal(out.ids[0], wanted.id);
  assert.match(out.text, /paraphrase/);
  assert(!selectMemories(store, { ...opts, allow: (m) => m.id !== wanted.id }).ids.includes(wanted.id));
});

test('status distinguishes available safeguards from enrolled work and respects agent memory preferences', async (t) => {
  const { status } = await import('../src/preservation/status710.ts');
  const h = setup(t);
  const s = status(
    h,
    { name: 'Brook', age: 30, summary: 'Gardener', personality: [], background: [], speech: [] },
    { memory: { enabled: false } },
  );
  assert.equal(s.dials, 25);
  assert.equal(s.memory, false);
  assert.equal(s.archived, 0);
  assert.equal(s.jobs, 0);
  assert(!h.db.prepare("select 1 from sqlite_master where name='native_work'").get());
});
test('simulator exercises real timers without making live deliveries', async () => {
  const { clockTrial } = await import('../src/preservation/rehearse710.ts');
  const p: Program = {
    agent,
    id: 'orchard',
    action: 'monitor',
    body: 'Local only',
    due: at,
    until: at + 86400000,
    source: id('timer'),
    version: 1,
    limit: 24,
    minutes: 60,
  };
  const stats = await clockTrial([p], at, 1);
  assert.equal(stats.executed, 24);
  assert(stats.matched && stats.exercised);
  await assert.rejects(clockTrial([p, p], at, 1));
  const { simulate, expectedRuns } = await import('../src/preservation/qualification.ts');
  const overdue: Program = { ...p, intervalFrom: 'completion', due: at - 1 };
  const step = 3600000;
  for (const lag of [1, 60000, step, step + 1]) {
    const jobs = [{ ...overdue, due: at - lag }];
    assert.equal(expectedRuns(jobs, at, at + 86400000)[0].at, at + step);
    assert.equal(simulate(jobs, at, 1)[0].first, at + step);
  }
  assert.equal(expectedRuns([{ ...overdue, due: at }], at, at + step)[0].at, at);
  assert.equal(expectedRuns([{ ...p, due: at - step }], at, at + step)[0].at, at);
  const resumed = await clockTrial([overdue], at, 1);
  assert.equal(resumed.executed, 23);
  assert(resumed.matched);
});

test('three owners can reuse references but cannot cross roots, revisions, audience or review grants', async (t) => {
  const m = await import('../src/preservation/archive710.ts');
  const hosts = ['orchid', 'copper', 'topaz'].map((s) => setup(t, s));
  for (const [i, h] of hosts.entries()) {
    const queue = {
      ...q,
      agent: h.agent,
      items: q.items.map((x) => ({ ...x, assertion: { ...x.assertion!, text: summary + ' ' + i } })),
    };
    m.archive(h, queue);
    const item = m.search(h, profile, 'spruce')[0];
    assert.equal(item.text, summary + ' ' + i);
    const next = { ...queue, fingerprint: id('refresh') };
    assert.throws(() => m.archive(h, next));
    assert.throws(() => m.search({ ...h, dir: hosts[(i + 1) % 3].dir }, profile, 'spruce'));
    const g = {
      agent: h.agent,
      profile,
      ref,
      revision: item.revision,
      workspace: 'orchard',
      reviewer: hash(pub),
      operator: id('owner'),
      until: Date.now() + 360000,
      action: 'project-history' as const,
    };
    m.authorize(h, g, pub, approve(g));
    assert.throws(() => m.authorize(h, g, pub, approve(g)));
    m.archive(h, next, queue.fingerprint);
    assert.throws(() => m.authorize(h, g, pub, approve(g)));
    assert(
      !m.recall(h, { mode: 'coding', channel: 'web', private: true, workspace: 'orchard', partner: null }, {}, 'spruce', true, Date.now()),
    );
  }
});
test('portable field read and one-time checkpoint require reviewed input, service and destination', async (t) => {
  const m = await import('../src/preservation/portable710.ts'),
    { putField } = await import('../src/preservation/programs.ts'),
    h = setup(t);
  const field = {
    name: 'orchard',
    text: summary,
    source: id('field'),
    kind: 'note' as const,
    revision: 1,
    when: at,
    provenance: { profile, subject, speaker: subject, audience: id('private'), events: [ref], revision: id('origin') },
  };
  putField(h, field);
  const service = {
    agent,
    profile,
    id: id('service'),
    account: id('local'),
    root: id(realpathSync(h.dir)),
    enabled: true,
    revision: id('revision'),
    dependencies: [id('dep')],
  };
  for (const adapter of ['inspect-field', 'advance-cursor'] as const) {
    const program: Program = {
      agent,
      version: 1,
      id: adapter,
      body: 'Review orchard',
      action: 'monitor',
      source: id(adapter),
      due: at,
      until: at + 600000,
      limit: 1,
    };
    const g = {
      agent,
      profile,
      service: service.id,
      program,
      adapter,
      until: program.until,
      registry: hash([service]),
      field: field.name,
      input: hash(field),
      operator: id('operator'),
      reviewer: hash(pub),
      ...(adapter === 'advance-cursor' ? { previous: 0 } : {}),
    };
    const bad = { ...g, input: id('mutated') };
    assert.throws(() => m.provision(h, bad, [service], pub, approve(bad)));
    const job = m.provision(h, g, [service], pub, approve(g));
    const result = await m.execute(h, job, at, at);
    assert(!result.includes(summary));
    await assert.rejects(m.execute(h, job, at, at));
  }
  assert.equal(h.db.prepare('select count(*) n from local_effects where position=1').get()?.n, 1);
});

test('signed owner delivery replacement pins sender, recipient and host and cannot deliver twice', async (t) => {
  const m = await import('../src/preservation/portable710.ts'),
    h = setup(t);
  const route = { channel: 'telegram' as const, account: '1234567', recipient: '7654321' };
  const program: Program = {
    agent,
    version: 1,
    id: 'water',
    body: 'Check orchard',
    action: 'notify',
    route,
    source: id('watering'),
    due: at,
    until: at + 600000,
    limit: 1,
  };
  const s = {
    agent,
    profile,
    id: id('bridge'),
    account: hash(['telegram', route.account]),
    root: id(realpathSync(h.dir)),
    enabled: true,
    revision: id('revision'),
    dependencies: [id('binding')],
  };
  const g = {
    agent,
    profile,
    service: s.id,
    program,
    adapter: 'telegram-owner' as const,
    until: program.until,
    registry: hash([s]),
    operator: id('operator'),
    reviewer: hash(pub),
  };
  const bad = { ...g, program: { ...program, route: { ...route, account: '2345' } } };
  assert.throws(() => m.provision(h, bad, [s], pub, approve(bad)));
  const job = m.provision(h, g, [s], pub, approve(g));
  assert.throws(() => m.lease(h, { ...job, route: { ...route, recipient: '98765' } }, at));
  enroll(h, job);
  changeProgram(h, job.id, 'resume', at);
  let calls = 0;
  const runtime = {
    ...h,
    allow: () => true,
    send: async (r: NonNullable<Program['route']>) => {
      assert.deepEqual(r, route);
      calls++;
    },
  };
  await pulse(runtime, at);
  await pulse(runtime, at + 1);
  assert.equal(calls, 1);
  assert.equal(h.db.prepare('select status from private_deliveries').get()?.status, 'acknowledged');
});

test('reviewed private history requires an explicit owner query, relevant terms and a separate purpose', async (t) => {
  const m = await import('../src/preservation/archive710.ts'),
    h = setup(t);
  const room = {
    ...q.items[0],
    ref: id('room'),
    scope: 'server_context',
    reason: 'binding',
    warnings: ['unverified author'],
  } as Queue['items'][number];
  assert.equal(m.archive(h, { ...q, items: [...q.items, room] }).held, 2);
  const results = m.search(h, profile, 'spruce');
  const plan = {
    agent,
    profile,
    operator: id('operator'),
    reviewer: hash(pub),
    action: 'private-history' as const,
    ref,
    revision: results.find((r) => r.ref === ref)!.revision,
    until: Date.now() + 60000,
  };
  const chat = { channel: 'web', mode: 'chat', private: true, partner: null };
  const question = 'Search private history for garden spruce';
  const read = (s = question, c = chat, o = {}, local = true, now = Date.now()) => m.recall(h, c, o, s, local, now);
  assert.equal(read(), '');
  const denied = { ...plan, ref: room.ref, revision: results.find((r) => r.ref === room.ref)!.revision };
  assert.throws(() => m.authorize(h, denied, pub, approve(denied)));
  assert.throws(() => m.authorize(h, plan, pub, approve(denied)));
  const granted = m.authorize(h, plan, pub, approve(plan));
  const { status } = await import('../src/preservation/status710.ts');
  const counts = status(h, { name: 'Brook', age: 30, summary: 'Gardener', personality: [], background: [], speech: [] }, {});
  assert.equal(counts.reviewedProjects, 0);
  assert.equal(counts.reviewedPrivateHistory, 1);
  assert.match(read(), /Unverified historical/);
  assert(read().includes(summary));
  for (const s of [
    'garden spruce',
    'Search private history for garden missing',
    'Search private history for garden',
    'Search private history for garden garden',
  ])
    assert.equal(read(s), '');
  for (const channel of ['discord', 'voice', 'signal', 'telegram']) assert.equal(read(question, { ...chat, channel }), '');
  assert.equal(read(question, chat, {}, false), '');
  assert.equal(read(question, chat, {}, true, plan.until), '');
  for (const o of [{ recorder: {} }, { outside: true }, { kidSafe: true }, { group: true }, { talk: true }, { persist: true }])
    assert.equal(read(question, chat, o), '');
  for (const change of [{ workspace: 'oak' }, { mode: 'coding', workspace: 'oak' }, { private: false }, { partner: 'guest' }])
    assert.equal(m.recall(h, { ...chat, ...change }, {}, question, true, Date.now()), '');
  withdraw(controlVault(h), agent, granted.receipt);
  assert.equal(read(), '');
});

test('routed history requires matching reviewed tasks, expires on routing changes and rolls back mixed grants', async (t) => {
  const m = await import('../src/preservation/archive710.ts');
  const h = setup(t);
  const row = (n: number) => ({
    ...q.items[0],
    ref: id('item' + n),
    revision: id('revision' + n),
    assertion: { ...q.items[0].assertion!, text: n === 2 ? 'Medical diagnosis for the account' : summary + ' ' + n },
  });
  const items = Array.from({ length: 8 }, (_, n) => row(n));
  const archived = m.archive(h, { ...q, items });
  const rows = items.map((r, i) => ({
    ref: r.ref,
    revision: i === 3 ? id('older') : r.revision,
    scope: i === 4 ? ('room' as const) : ('task' as const),
    anchor: 'none' as const,
    conflict: i === 5,
  }));
  const plan = { agent, profile, source: id('manifest'), rows };
  const revision = m.routeHistory(h, plan).revision;
  assert.equal(typeof m.screenHistory, 'function');
  const screen = () => m.screenHistory(h, profile, revision, archived.revision);
  assert.throws(() => m.screenHistory(h, profile, revision, id('wrong')));
  assert.throws(() => m.screenHistory({ ...h, agent: 'other' }, profile, revision, archived.revision));
  const list = screen();
  assert.deepEqual(
    list.map((x) => x.ref).sort(),
    items
      .filter((_, i) => i < 2 || i > 5)
      .map((x) => x.ref)
      .sort(),
  );
  assert(!JSON.stringify(list).includes(summary));
  const grants = list.map((x) => {
    const plan = {
      ...x,
      agent,
      profile,
      operator: id('operator'),
      reviewer: hash(pub),
      until: Date.now() + 300000,
      action: 'private-history' as const,
    };
    return { plan, signature: approve(plan) };
  });
  const chat = { channel: 'web', mode: 'chat', private: true, partner: null };
  const ask = () => m.recall(h, chat, {}, 'Search private history for garden spruce', true, Date.now());
  assert.equal(ask(), '');
  assert.throws(() => m.authorizeHistory(h, [grants[0], { ...grants[1], signature: grants[0].signature }], pub));
  assert.equal(ask(), '');
  const bad = { ...grants[0].plan, routes: undefined };
  assert.throws(() => m.authorize(h, bad, pub, approve(bad)));
  assert.equal(m.authorizeHistory(h, grants, pub).reviewed, 4);
  assert(ask().includes(summary));
  assert.match(ask(), /more matches/i);
  assert.equal(JSON.parse(ask().split('\n').at(-1)!).length, 3);
  assert.equal(screen().length, 0);
  const held = m.routeHistory(h, { ...plan, previous: revision, rows: rows.map((r) => ({ ...r, conflict: true })) });
  assert.equal(ask(), '');
  assert.throws(screen);
  const back = m.routeHistory(h, { ...plan, previous: held.revision });
  assert.equal(ask(), '');
  assert.notEqual(back.revision, revision);
  assert.deepEqual(m.routeHistory(h, plan), back);
  assert.throws(() => m.authorizeHistory(h, grants, pub));
  assert.equal(m.screenHistory(h, profile, back.revision, archived.revision).length, 4);
});
