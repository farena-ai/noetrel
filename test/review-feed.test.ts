import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { prepareSignals, type Rule } from '../src/preservation/workflow-signals.ts';
import { reserveFeed, finishFeed } from '../src/preservation/feed-pacing.ts';
import { generateKeyPairSync, sign } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { digest } from '../src/preservation/vault.ts';
import { fingerprint as hash } from '../src/preservation/ledger78.ts';
import { changeProgram, enroll, dispatch, reviewState, workLog, controlVault } from '../src/preservation/programs.ts';
import { withdraw } from '../src/preservation/reasoning.ts';
import { provision, submitFeed } from '../src/preservation/portable710.ts';

function keypair() {
  const k = generateKeyPairSync('ed25519');
  const pub = k.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  return { pub, sign: (value: unknown) => sign(null, Buffer.from(hash(value)), k.privateKey).toString('base64') };
}
function setup(
  t: TestContext,
  agent = 'orange',
  sources?: string[],
  options: {
    independent?: true;
    signal?: Rule;
    alternative?: {original:string;filter:string};
    extracts?: true;
    documents?: true;
    alerts?: true;
    papers?: true;
    pages?: { id: string; revision: string }[];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'feed-'));
  const db = new DatabaseSync(options.documents || options.alerts || options.papers || options.pages || options.alternative || options.signal ? join(dir, 'sara.db') : ':memory:');
  t.after(() => {
    if (h.db.isOpen) h.db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const h = {
    agent,
    db,
    dir,
    handle: async () => {
      throw Error('unexpected handler');
    },
  };
  const reviewer = keypair(),
    sender = keypair(),
    profile = digest(agent),
    due = Date.now() + (options.alerts || options.documents || options.papers || options.pages || options.alternative || options.signal ? 30000 : 3000);
  const service = {
    agent,
    profile,
    id: digest('feed'),
    root: digest(realpathSync(dir)),
    account: digest(agent + 'account'),
    enabled: true,
    revision: digest('rev'),
    dependencies: [digest('module')],
  };
  const program = {
    agent,
    id: 'watcher',
    action: 'monitor' as const,
    version: 1,
    source: digest('job'),
    body: 'Review updates',
    minutes: 5,
    limit: 300,
    due,
    until: due + 86400000,
  };
  const policy = {
    ...options,
    ...(sources ? { sources } : {}),
    publisher: hash(sender.pub),
    scope: digest('room'),
    freshness: 60000,
    rules:
      options.documents || options.alerts || options.papers || options.pages || options.alternative || options.signal
        ? [{ metric: 'eligible', minimum: 1 }]
        : [
            { metric: 'priority', minimum: 2 },
            { metric: 'quiet', maximum: 0, minimum: 0 },
          ],
  };
  const grant = {
    agent,
    profile,
    program,
    until: program.until,
    adapter: 'review-feed' as const,
    service: service.id,
    registry: hash([service]),
    reviewer: hash(reviewer.pub),
    operator: digest('operator'),
    policy,
  };
  const bind = (g: typeof grant) => provision(h, g, [service], reviewer.pub, reviewer.sign(g));
  const job = bind(grant);
  enroll(h, job);
  const item = { id: digest('event'), values: { priority: 2, quiet: 0 } };
  const batch = {
    agent,
    receipt: job.portable,
    account: service.account,
    revision: service.revision,
    scope: policy.scope,
    captured: due - 100,
    due,
    items: [item, { id: digest('muted'), values: { priority: 4, quiet: 1 } }],
  };
  const send = (b: import('../src/preservation/review-feed.ts').Batch) => submitFeed(h, job, b, sender.pub, sender.sign(b), b.due);
  const run = async (now: number) => {
    await dispatch(h, 'timer', now);
    return JSON.parse(String(workLog(h, job.id).find((r) => 'due' in r && r.due === now)?.result));
  };
  return { h, grant, bind, sender, reviewer, job, batch, send, due, run, service };
}

test('signed feed decisions run inside the native timer without sending, rerouting or repeating a draft', async (t) => {
  const { h, job, batch, send, due, run } = setup(t);
  assert.equal(reviewState(h)[0].state, 'suspended');
  send(batch);
  assert.throws(() => send(batch));
  assert.equal(await dispatch(h, 'timer', due), 0);
  changeProgram(h, job.id, 'resume', due);
  const result = await run(due);
  assert.deepEqual(result.review, [batch.items[0].id]);
  assert.equal(result.status, 'review');
  assert(!JSON.stringify(h.db.prepare('select * from native_runs').all()).includes(batch.items[0].id));
  const next = due + 300000;
  send({ ...batch, due: next, captured: next - 10 });
  assert.deepEqual((await run(next)).review, []);
  assert.equal((await run(next + 300000)).status, 'missing');
  assert.throws(() => send(batch));
});
test('feed binding rejects untrusted signers, foreign scopes, invalid metrics and replayed occurrences', (t) => {
  const { h, job, grant, bind, batch, sender, send, due } = setup(t);
  const other = setup(t, 'violet');
  assert.throws(() => submitFeed(other.h, job, batch, sender.pub, sender.sign(batch), due));
  const imposter = keypair();
  assert.throws(() => submitFeed(h, job, batch, imposter.pub, imposter.sign(batch), due));
  for (const patch of [
    { scope: digest('other') },
    { revision: digest('other') },
    { account: digest('other') },
    { agent: 'other' },
    { receipt: digest('other') },
    { due: due + 100 },
    { captured: due + 1 },
    { captured: due - 60001 },
    { items: [...batch.items, ...batch.items] },
    { items: Array.from({ length: 41 }, (_, i) => ({ ...batch.items[0], id: digest(String(i)) })) },
    { items: [{ id: digest('bad'), values: { priority: 3, quiet: 0, extra: 1 } }] },
    { items: [{ id: digest('bad'), values: { priority: 1.2, quiet: 0 } }] },
    { items: [{ id: digest('bad'), values: { quiet: 0 } }] },
    { raw: 'unreviewed text' },
  ])
    assert.throws(() => send({ ...batch, ...patch } as typeof batch));
  assert.throws(() => submitFeed(h, job, { ...batch, items: [] }, sender.pub, sender.sign(batch), due));
  for (const patch of [
    { rules: [] },
    { freshness: 0 },
    { publisher: grant.reviewer },
    { rules: [{ metric: 'priority', maximum: 0, minimum: 1 }] },
  ])
    assert.throws(() => bind({ ...grant, policy: { ...grant.policy, ...patch } }));
});
test('consumption rechecks expiry, withdrawal and sealed input even after submission', async (t) => {
  for (const fault of ['expired', 'revoked', 'corrupt']) {
    const { h, job, grant, batch, send, due } = setup(t);
    send(batch);
    changeProgram(h, job.id, 'resume', due);
    if (fault === 'revoked') withdraw(controlVault(h), h.agent, grant.policy.publisher);
    if (fault === 'corrupt') h.db.exec("update review_inputs set payload='untrusted'");
    await dispatch(h, 'timer', due + (fault === 'expired' ? 61000 : 0));
    if (fault === 'expired') assert.equal(JSON.parse(String(workLog(h, job.id)[0].result)).status, 'expired');
    else assert.equal(reviewState(h)[0].state, fault === 'revoked' ? 'suspended' : 'uncertain');
  }
});

test('a failed submit rolls back with the outer transaction, and only fresh qualifying ids enter the review log', async (t) => {
  const { h, batch, send, due, job, run } = setup(t);
  h.db.exec('begin');
  send(batch);
  h.db.exec('rollback');
  send(batch);
  changeProgram(h, job.id, 'resume', due);
  withdraw(controlVault(h), h.agent, batch.items[0].id);
  assert.equal((await run(due)).status, 'clear');
  const next = due + 300000;
  send({ ...batch, due: next, captured: next - 1, items: [{ ...batch.items[1], values: { quiet: 0, priority: 5 } }] });
  assert.deepEqual((await run(next)).review, [batch.items[1].id]);
  assert.equal(h.db.prepare('select count(*) n from review_inputs').get()?.n, 0);
});

test('a signed partial collection cannot silently clear a watch or burn its cursor', async (t) => {
  const { h, job, batch, send, due, run } = setup(t);
  changeProgram(h, job.id, 'resume', due);
  const partial = { ...batch, coverage: { expected: 6, received: 5, reason: 'denied' as const } };
  send(partial);
  assert.equal((await run(due)).status, 'incomplete');
  const next = due + 300000;
  send({ ...batch, due: next, captured: next });
  assert.deepEqual((await run(next)).review, [batch.items[0].id]);
});

test('large monitor output is confidential and bound to the run, including across three agents', async (t) => {
  const body = 'private-📒'.repeat(220000);
  for (const agent of ['orange', 'violet', 'orchid']) {
    const { h, grant, due } = setup(t, agent);
    const job = { ...grant.program, id: 'local', source: digest('local-source') };
    const host = { ...h, handle: async () => body + agent };
    enroll(host, job);
    changeProgram(host, job.id, 'resume', due);
    await dispatch(host, 'timer', due);
    const [first] = workLog(host, job.id);
    assert.equal('status' in first && first.status, 'completed');
    assert.ok(first.result === body + agent);
    const sealed = String(h.db.prepare('select result from native_runs where id=?').get(job.id)?.result);
    assert.ok(!sealed.includes('private-'));
    assert.throws(() => workLog({ ...h, agent: 'other' }, job.id));
    await dispatch(host, 'timer', due + 300000);
    h.db.prepare('update native_runs set result=? where id=? and due=?').run(sealed, job.id, due + 300000);
    assert.throws(() => workLog(h, job.id));
  }
});

test('competing background model jobs keep the next occurrence ready until capacity returns', async (t) => {
  const jobs = ['orange', 'violet', 'orchid'].map((agent) => {
    const { h, grant, due } = setup(t, agent);
    const job = {
      ...grant.program,
      id: 'draft',
      source: digest('proposal'),
      limit: 2,
      action: 'reflect' as const,
      model: { provider: 'local', name: 'test', tokens: 100 },
    };
    enroll(h, job);
    changeProgram(h, job.id, 'resume', due);
    return { h, job, due };
  });
  let resume = () => {};
  const hold = new Promise<void>((ok) => {
    resume = ok;
  });
  const a = jobs[0];
  const pending = dispatch(
    {
      ...a.h,
      handle: async () => {
        await hold;
        return 'one';
      },
    },
    'timer',
    a.due,
    'draft',
  );
  try {
    for (const { h, due } of jobs.slice(1)) {
      assert.equal(await dispatch({ ...h, handle: async () => 'two' }, 'timer', due, 'draft'), 0);
      assert.equal(workLog(h, 'draft').length, 0);
    }
  } finally {
    resume();
    await pending;
  }
  for (const { h, due } of jobs.slice(1)) {
    await dispatch({ ...h, handle: async () => h.agent }, 'timer', due, 'draft');
    assert.equal(workLog(h, 'draft')[0].result, h.agent);
  }
});

test('a pinned source set requires fresh per-source receipts and honors revocation at consumption', async (t) => {
  const sources = [digest('primary'), digest('secondary')];
  const { h, job, batch, send, due, run } = setup(t, 'orange', sources);
  changeProgram(h, job.id, 'resume', due);
  const verified = sources.map((id) => ({ id, observed: batch.captured, revision: digest('snapshot-' + id) }));
  assert.throws(() => send(batch));
  for (const receipts of [
    verified.slice(0, 1),
    verified.slice().reverse().fill(verified[0]),
    [verified[0], { ...verified[1], observed: due + 1 }],
    [verified[0], { ...verified[1], id: digest('unknown') }],
  ]) {
    const invalid = { ...batch, receipts };
    assert.throws(() => send(invalid));
  }
  const full = { ...batch, receipts: verified };
  send(full);
  withdraw(controlVault(h), h.agent, verified[0].revision);
  assert.equal((await run(due)).status, 'withdrawn');
  const next = due + 300000;
  const retry = { ...full, due: next, captured: next, receipts: verified.map((x) => ({ ...x, revision: digest('next'), observed: next })) };
  send(retry);
  assert.deepEqual((await run(next)).review, [batch.items[0].id]);
});

test('an agent can partition unresolved history without making it recallable', async (t) => {
  const api = await import('../src/preservation/archive710.ts');
  assert.ok('routeHistory' in api);
  const { h, grant } = setup(t);
  const other = setup(t, 'violet');
  const a = { ref: digest('fact'), revision: digest('v1'), scope: 'task' as const, anchor: 'session' as const, conflict: false };
  const b = { ...a, ref: digest('other'), scope: 'room' as const, anchor: 'paraphrase' as const };
  const c = { ...a, ref: digest('last'), conflict: true };
  const plan = { agent: h.agent, profile: grant.profile, source: digest('review'), rows: [a, b, c] };
  const { routeHistory, readRoutes } = api;
  const logged = routeHistory(h, plan);
  assert.equal(logged.counts['session-review'], 1);
  assert.equal(logged.counts['evidence-only'], 1);
  assert.equal(logged.counts['conflict'], 1);
  assert.deepEqual(routeHistory(h, plan), logged);
  assert.throws(() => routeHistory(h, { ...plan, rows: [a, a] }));
  assert.throws(() => routeHistory(other.h, plan));
  assert.throws(() => routeHistory(h, { ...plan, profile: digest('wrong') }));
  assert.throws(() => routeHistory(h, { ...plan, rows: [{ ...b, anchor: 'session' }] }));
  const injected = { ...a, recall: true };
  assert.throws(() => routeHistory(h, { ...plan, rows: [injected] }));
  assert.throws(() => routeHistory(h, { ...plan, rows: [a] }));
  const read = () => readRoutes(h, grant.profile, logged.revision);
  assert(read().every((x) => x.recall === false));
  assert.equal(read().length, 3);
  assert.throws(() => readRoutes(other.h, other.grant.profile, logged.revision));
  withdraw(controlVault(h), h.agent, b.ref);
  assert.equal(read().length, 2);
  assert.equal(h.db.prepare("select 1 from sqlite_master where name='history_private_grants'").get(), undefined);
});

test('candidate statements need direct evidence from the exact account and agent', async () => {
  const api = await import('../src/preservation/review-feed.ts');
  assert.ok('verifyExtracts' in api);
  const now = Date.now();
  const ctx = { agent: 'orange', profile: digest('system'), account: digest('number'), scope: digest('owner') };
  const row = {
    ...ctx,
    source: digest('origin'),
    revision: digest('version'),
    observed: now - 1,
    expires: now + 5000,
    approved: true,
    authorVerified: true,
    direct: true,
    critical: false,
    humanReviewed: false,
    text: 'The green notebook has a blue cover.',
  };
  const claim = { source: row.source, revision: row.revision, text: row.text };
  assert(api.verifyExtracts(ctx, [claim], [row], now));
  assert(!api.verifyExtracts(ctx, [claim], [row, row], now));
  assert(!api.verifyExtracts(ctx, [{ ...claim, text: row.text + ' I wrote it.' }], [row], now));
  for (const diff of [
    { direct: false },
    { observed: now + 1 },
    { observed: now - 86400001 },
    { expires: now },
    { agent: 'blue' },
    { profile: digest('x') },
    { account: digest('x') },
    { scope: digest('x') },
    { authorVerified: false },
    { critical: true },
    { approved: false },
    { revision: digest('other') },
  ]) {
    assert(!api.verifyExtracts(ctx, [claim], [{ ...row, ...diff }], now));
  }
  assert(api.verifyExtracts(ctx, [claim], [{ ...row, critical: true, humanReviewed: true }], now));
});

test('monitor chunks reject truncation, reordering, replacement, extra data and foreign contexts', async (t) => {
  const { h } = setup(t);
  const { openResult, sealResult } = await import('../src/preservation/work-result.ts');
  const v = controlVault(h);
  const text = '📁'.repeat(280000);
  const sealed = sealResult(v, 'one', text);
  assert.ok(openResult(v, 'one', sealed) === text);
  const [kind, head, a, b, c] = sealed.split(':');
  const other = sealResult(v, 'one', text).split(':');
  for (const parts of [
    [a, b],
    [b, a, c],
    [a, b, c, c],
    [other[2], b, c],
  ]) {
    assert.throws(() => openResult(v, 'one', [kind, head, ...parts].join(':')));
  }
  assert.throws(() => openResult(v, 'two', sealed));
  assert.throws(() => sealResult(v, 'one', 'x'.repeat(8 * 1024 * 1024 + 1)));
  assert.equal(openResult(v, 'legacy', v.seal('ok', 'legacy')), 'ok');
});

test('only independently signed, current extracts pass review, with no permission to change identity', async (t) => {
  const { h, grant } = setup(t);
  const key = keypair(),
    { inspectExtracts } = await import('../src/preservation/review-feed.ts');
  const ctx = { agent: h.agent, profile: grant.profile, account: digest('external'), scope: digest('private') };
  const when = Date.now();
  const item = { source: digest('source-event'), revision: digest('content'), text: 'A signed test quotation for review.' };
  const plan = {
    ...ctx,
    operator: digest('operator'),
    reviewer: hash(key.pub),
    claims: [item],
    evidence: [
      {
        ...ctx,
        ...item,
        observed: when,
        expires: when + 1000,
        approved: true,
        direct: true,
        authorVerified: true,
        critical: false,
        humanReviewed: false,
      },
    ],
  };
  const check = () => inspectExtracts(h, plan, key.pub, key.sign(plan), when);
  const result = await check();
  assert.equal(result.matched, 1);
  assert.equal(result.installation, false);
  assert.equal(result.recall, false);
  await assert.rejects(inspectExtracts(h, plan, key.pub, key.sign({ ...plan, agent: 'orchid' }), when));
  await assert.rejects(inspectExtracts(h, plan, key.pub, key.sign(plan), when + 1000));
  withdraw(controlVault(h), h.agent, item.source);
  await assert.rejects(check());
});

test('a loopback model endpoint cannot stand in for a locally running background model', async (t) => {
  const { boundEndpoint } = await import('../src/preservation/runtime.ts');
  const { grant } = setup(t);
  const config = { id: 'local', kind: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1', local: true };
  for (const name of ['demo:tiny', 'demo:cloud', 'demo:8b-cloud']) {
    const endpoint = digest(JSON.stringify([grant.agent, config.id, config.kind, config.baseUrl, name]));
    const model = { name, provider: config.id, tokens: 100, endpoint };
    assert.equal(boundEndpoint({ ...grant.program, action: 'reflect', model }, config), name === 'demo:tiny');
  }
});

test('native model requests keep the no-redirect policy even with a cached context size', async (t) => {
  const { listen } = await import('./helpers.ts');
  const { noteOllamaDaemon, resetDaemonHardware } = await import('../src/model-context.ts');
  const { OpenAICompatibleProvider, resetOllamaContext } = await import('../src/providers/openai-compatible.ts');
  const seen: string[] = [];
  const { server, url } = await listen((req, res) => {
    seen.push(String(req.url));
    req.resume();
    if (req.url === '/api/chat') res.writeHead(307, { location: '/other' }).end();
    else res.writeHead(403).end();
  });
  t.after(() => {
    server.close();
    resetOllamaContext();
    resetDaemonHardware();
  });
  const baseUrl = url + '/v1';
  noteOllamaDaemon(baseUrl);
  const provider = new OpenAICompatibleProvider({ id: 'local', label: 'Local', kind: 'openai-compatible', baseUrl, local: true });
  await assert.rejects(async () => {
    for await (const event of provider.stream({
      model: 'demo:tiny',
      messages: [{ role: 'user', content: 'Dry run' }],
      redirect: 'error',
      numCtx: 4096,
    }))
      void event;
  });
  assert.deepEqual(seen, ['/api/chat']);
});

test('independent feeds preserve partial evidence without advancing the complete cursor', async (t) => {
  const sources = [digest('station'), digest('missing')];
  const { h, job, batch, send, due, run } = setup(t, 'orange', sources, { independent: true });
  changeProgram(h, job.id, 'resume', due);
  const receipts = sources.map((id) => ({ id, revision: digest(id), observed: batch.captured }));
  const partial = {
    ...batch,
    items: batch.items.map((x) => ({ ...x, source: sources[0] })),
    receipts: receipts.slice(0, 1),
    coverage: { expected: 2, received: 1, reason: 'limited' as const },
  };
  assert.throws(() => send({ ...partial, items: batch.items }));
  assert.throws(() => send({ ...partial, items: [{ ...partial.items[0], source: sources[1] }] }));
  send(partial);
  const r = await run(due);
  assert.equal(r.status, 'incomplete');
  assert.deepEqual(r.missing, [sources[1]]);
  assert.deepEqual(r.provisional, [batch.items[0].id]);
  assert.deepEqual(r.review, []);
  assert.equal(h.db.prepare('select count(*) n from review_seen').get()?.n, 0);
  const next = due + 300000;
  send({
    ...batch,
    items: partial.items,
    captured: next,
    due: next,
    receipts: receipts.map((x) => ({ ...x, observed: next })),
  });
  assert.deepEqual((await run(next)).review, [batch.items[0].id]);
});
test('review timers require a current signed extract from their own reviewer, account and agent', async (t) => {
  const m = await import('../src/preservation/portable710.ts');
  const { h, job, grant, reviewer, batch, send, due, run } = setup(t, 'orchid', undefined, { extracts: true });
  const item = { source: digest('record'), revision: digest('body'), text: 'A sample directly reviewed sentence.' };
  const boundary = { agent: h.agent, profile: grant.profile, account: batch.account, scope: batch.scope };
  const note = {
    ...boundary,
    ...item,
    observed: due - 200,
    expires: due + 610000,
    authorVerified: true,
    direct: true,
    approved: true,
    critical: true,
    humanReviewed: true,
  };
  const plan = { ...boundary, operator: grant.operator, reviewer: grant.reviewer, claims: [item], evidence: [note] };
  const register = (p = plan, k = reviewer) => m.registerExtracts(h, job, p, k.pub, k.sign(p), due);
  const wrong = keypair();
  await assert.rejects(register({ ...plan, reviewer: hash(wrong.pub) }, wrong));
  await assert.rejects(register({ ...plan, operator: digest('different') }));
  await assert.rejects(register({ ...plan, claims: [{ ...item, text: 'This was not part of the reviewed evidence.' }] }));
  await assert.rejects(register({ ...plan, evidence: [{ ...note, humanReviewed: false }] }));
  const approved = await register();
  assert(!JSON.stringify(approved).includes(item.text));
  changeProgram(h, job.id, 'resume', due);
  send(batch);
  assert.equal((await run(due)).status, 'unverified');
  const items = [{ ...batch.items[0], id: approved.ids[0] }];
  send({ ...batch, items, due: due + 300000, captured: due + 300000 });
  assert.deepEqual((await run(due + 300000)).review, [approved.ids[0]]);
  send({ ...batch, items, due: due + 600000, captured: due + 600000 });
  withdraw(controlVault(h), h.agent, item.source);
  assert.equal((await run(due + 600000)).status, 'unverified');
  const other = setup(t, 'violet', undefined, { extracts: true });
  changeProgram(other.h, other.job.id, 'resume', other.due);
  other.send({ ...other.batch, items });
  assert.equal((await other.run(other.due)).status, 'unverified');
});

test('an extract cannot survive a changed revision, an earlier capture or expiry', async (t) => {
  const { registerExtracts } = await import('../src/preservation/portable710.ts');
  const source = digest('entry'),
    revision = digest('version');
  const { h, job, grant, reviewer, batch, send, due, run } = setup(t, 'gold', [source], { extracts: true, independent: true });
  const boundary = { agent: h.agent, profile: grant.profile, account: batch.account, scope: batch.scope };
  const claim = { source, revision, text: 'This is the approved published version.' };
  const note = {
    ...claim,
    ...boundary,
    observed: due - 10,
    expires: due + 900000,
    critical: false,
    humanReviewed: false,
    authorVerified: true,
    approved: true,
    direct: true,
  };
  const plan = { ...boundary, reviewer: grant.reviewer, operator: grant.operator, claims: [claim], evidence: [note] };
  const { ids } = await registerExtracts(h, job, plan, reviewer.pub, reviewer.sign(plan), due);
  changeProgram(h, job.id, 'resume', due);
  for (let n = 0; n < 4; n++) {
    const now = due + n * 300000,
      captured = n === 0 ? batch.captured : now;
    send({
      ...batch,
      due: now,
      captured,
      receipts: [{ id: source, revision: n === 1 ? digest('replacement') : revision, observed: captured }],
      items: [{ ...batch.items[0], id: ids[0], source }],
    });
    assert.equal((await run(now)).status, n === 2 ? 'review' : 'unverified');
  }
  assert.equal(h.db.prepare('select count(*) n from review_seen').get()?.n, 1);
});

function prepareViaCli(dir: string, agent: string, op: object) {
  const file = join(dir, 'op.json'),
    output = join(dir, 'result.json');
  writeFileSync(join(dir, 'companion.json'), JSON.stringify({ id: agent }));
  const data = JSON.stringify({ agent, ...op, output });
  writeFileSync(file, data);
  const child = spawnSync(process.execPath, ['scripts/preserve.ts', 'program', dir, agent, file, digest(data), '--offline-approved'], {
    encoding: 'utf8',
    timeout: 30000,
    env: { ...process.env, NOETREL_STRICT_AGENTS: '1' },
  });
  assert.equal(child.status, 0, child.stderr + child.stdout);
  return JSON.parse(readFileSync(output, 'utf8')) as import('../src/preservation/review-feed.ts').Batch;
}

test('an alert expiring between capture and execution stays unseen for a later retry', async (t) => {
  const source = digest('road');
  const { h, job, batch, due, grant, send, run } = setup(t, 'forest', [source], { independent: true, alerts: true });
  const rules = {
    agent: h.agent,
    account: batch.account,
    scope: batch.scope,
    profile: grant.profile,
    latitude: 10,
    longitude: 20,
    radiusMeters: 200,
  };
  const observed = Date.now();
  const item = {
    id: digest('bridge'),
    latitude: 10,
    longitude: 20,
    beginTime: observed - 100,
    updateTime: { time: observed },
    endTime: { time: due + 2000 },
    active: true,
    verified: true,
  };
  const prepared = prepareViaCli(h.dir, h.agent, {
    operation: 'prepare-alerts',
    program: job,
    rules,
    snapshots: [{ ...rules, id: source, revision: digest('body'), observed, items: [item] }],
  });
  assert.equal(prepared.items.length, 1);
  assert.throws(() => send({ ...prepared, items: [{ ...prepared.items[0], expires: undefined }] }));
  changeProgram(h, job.id, 'resume', due);
  send(prepared);
  await dispatch(h, 'timer', due + 2000);
  assert.equal(JSON.parse(String(workLog(h, job.id)[0].result)).status, 'expired');
  assert.equal(h.db.prepare('select count(*) n from review_seen').get()?.n, 0);
  const next = due + 300000;
  send({
    ...prepared,
    captured: next,
    due: next,
    receipts: [{ id: source, revision: digest('updated'), observed: next }],
    items: [{ ...prepared.items[0], expires: next + 5000 }],
  });
  assert.deepEqual((await run(next)).review, [prepared.items[0].id]);
});

test('reviewed documents bind whole lines to the original revision through the operator and timer', async (t) => {
  const { registerExtracts } = await import('../src/preservation/portable710.ts');
  const source = digest('press');
  const { h, job, grant, reviewer, batch, send, due, run } = setup(t, 'orchard', [source], {
    independent: true,
    extracts: true,
    documents: true,
  });
  const boundary = { agent: h.agent, profile: grant.profile, account: batch.account, scope: batch.scope };
  const text = 'The crossing closes on Tuesday.';
  const doc = { ...boundary, source, text: 'Bulletin\n' + text };
  const quote = { source, text, revision: digest(doc.text) };
  const note = {
    ...boundary,
    ...quote,
    observed: Date.now() - 5,
    expires: due + 60000,
    critical: true,
    humanReviewed: true,
    authorVerified: true,
    approved: true,
    direct: true,
  };
  const plan = { ...boundary, operator: grant.operator, reviewer: grant.reviewer, claims: [quote], evidence: [note] };
  const register = (docs?: (typeof doc)[]) => registerExtracts(h, job, plan, reviewer.pub, reviewer.sign(plan), due, docs);
  await assert.rejects(register());
  for (const patch of [
    { text },
    { agent: 'foreign' },
    { account: digest('other') },
    { source: digest('foreign') },
    { scope: digest('elsewhere') },
  ])
    await assert.rejects(register([{ ...doc, ...patch }]));
  const partial = { ...plan, claims: [{ ...quote, text: text.slice(0, -1) }], evidence: [{ ...note, text: text.slice(0, -1) }] };
  await assert.rejects(registerExtracts(h, job, partial, reviewer.pub, reviewer.sign(partial), due, [doc]));
  const publicKey = join(h.dir, 'reviewer.pub');
  writeFileSync(publicKey, reviewer.pub);
  const prepared = prepareViaCli(h.dir, h.agent, {
    operation: 'prepare-extracts',
    program: job,
    plan,
    documents: [doc],
    publicKey,
    keyHash: digest(reviewer.pub),
    signature: reviewer.sign(plan),
  });
  assert(!JSON.stringify(prepared).includes('crossing'));
  assert.equal(prepared.receipts?.[0].revision, quote.revision);
  changeProgram(h, job.id, 'resume', due);
  send(prepared);
  assert.deepEqual((await run(due)).review, [prepared.items[0].id]);
});

test('retiring a position needs both signatures and never manufactures a cursor or source receipt', async (t) => {
  const { lease } = await import('../src/preservation/portable710.ts');
  const keep = digest('available'),
    missing = digest('missing'),
    revision = digest('last real position');
  const { h, grant, reviewer, sender, service, batch, due } = setup(t, 'harbor', [keep, missing], { independent: true });
  const owner = keypair();
  const original = { ...grant, operator: hash(owner.pub), program: { ...grant.program, id: 'reduced', source: digest('second monitor') } };
  const entries = [{ source: missing, revision }];
  const retirement = { entries, key: owner.pub, signature: owner.sign(['retire-sources-v1', original, entries]) };
  const approved = { ...original, retirement };
  const admit = (g: typeof approved) => provision(h, g, [service], reviewer.pub, reviewer.sign(g));
  assert.throws(() => admit({ ...approved, retirement: { ...retirement, key: sender.pub } }));
  assert.throws(() => admit({ ...approved, retirement: { ...retirement, entries: [{ source: keep, revision }] } }));
  assert.throws(() => admit({ ...approved, program: { ...original.program, id: 'different' } }));
  const empty = [...entries, { source: keep, revision }];
  assert.throws(() =>
    admit({ ...approved, retirement: { ...retirement, entries: empty, signature: owner.sign(['retire-sources-v1', original, empty]) } }),
  );
  const job = admit(approved);
  enroll(h, job);
  assert.deepEqual(lease(h, job, due).feed?.policy.sources, [keep]);
  const input = {
    ...batch,
    receipt: job.portable,
    items: [{ ...batch.items[0], source: keep }],
    receipts: [{ id: keep, revision: digest('current'), observed: batch.captured }],
  };
  const send = (value: typeof input) => submitFeed(h, job, value, sender.pub, sender.sign(value), due);
  assert.throws(() => send({ ...input, items: [{ ...input.items[0], source: missing }] }));
  send(input);
  changeProgram(h, job.id, 'resume', due);
  await dispatch(h, 'timer', due);
  const result = JSON.parse(String(workLog(h, job.id)[0].result));
  assert.equal(result.retired, 1);
  assert.deepEqual(result.review, [batch.items[0].id]);
  assert(!JSON.stringify(result).includes(missing));
  withdraw(controlVault(h), h.agent, revision);
  assert.throws(() => lease(h, job, due));
});

test('approved page baselines survive failed sources and publishers cannot hide a changed digest', async (t) => {
  const a = digest('a'),
    b = digest('b');
  const pages = [
    { id: a, revision: digest('Before') },
    { id: b, revision: digest('Current') },
  ];
  const { h, job, grant, batch, send, due, run } = setup(t, 'spring', [a, b], { independent: true, pages });
  const rules = { agent: h.agent, profile: grant.profile, account: batch.account, scope: batch.scope };
  const snapshots = pages.map(({ id }) => ({ ...rules, id, observed: Date.now(), text: 'Current', verified: true, status: 200 }));
  const prepared = prepareViaCli(h.dir, h.agent, { operation: 'prepare-pages', program: job, rules, snapshots });
  assert.equal(prepared.items.length, 1);
  assert.equal(prepared.items[0].source, a);
  assert(!JSON.stringify(prepared).includes('Current'));
  assert.throws(() => send({ ...prepared, items: [] }));
  assert.throws(() => send({ ...prepared, items: [{ ...prepared.items[0], id: digest('fake') }] }));
  const { preparePages } = await import('../src/preservation/collection.ts');
  for (const [status, reason] of [
    [403, 'denied'],
    [429, 'limited'],
    [500, 'unverified'],
  ] as const) {
    const incomplete = preparePages(rules, pages, [snapshots[0], { ...snapshots[1], status }], due);
    assert.equal(incomplete.coverage?.reason, reason);
    assert.equal(incomplete.receipts?.length, 1);
  }
  assert.throws(() => preparePages(rules, pages, [{ ...snapshots[0], account: digest('foreign') }], due));
  changeProgram(h, job.id, 'resume', due);
  send({ ...prepared, ...preparePages(rules, pages, [snapshots[0]], due) });
  assert.equal((await run(due)).status, 'incomplete');
  const next = due + 300000;
  send({ ...prepared, captured: next, due: next, receipts: prepared.receipts!.map((r) => ({ ...r, observed: next })) });
  assert.deepEqual((await run(next)).review, [prepared.items[0].id]);
  assert.equal(pages[0].revision, digest('Before'));
});

test('overlapping research feeds preserve independent coverage but review a publication only once', async (t) => {
  const { preparePapers } = await import('../src/preservation/collection.ts');
  const sources = [digest('first'), digest('second')];
  const { h, job, grant, batch, send, due, run } = setup(t, 'ocean', sources, { independent: true, papers: true });
  const boundary = { agent: h.agent, profile: grant.profile, account: batch.account, scope: batch.scope };
  const rules = {
    ...boundary,
    ageHours: 48,
    topics: [
      {
        category: 'cs.CL',
        all: [
          { field: 'title' as const, any: ['language', 'speech'] },
          { field: 'abstract' as const, any: ['small models'] },
        ],
      },
    ],
  };
  const observed = Date.now();
  const paper = {
    id: digest('publication'),
    title: 'Speech synthesis',
    abstract: 'Efficient small models',
    categories: ['cs.CL'],
    published: observed - 100,
  };
  const snapshots = sources.map((id) => ({ ...boundary, id, revision: digest(id), observed, items: [paper] }));
  const prepared = prepareViaCli(h.dir, h.agent, { operation: 'prepare-papers', program: job, rules, snapshots });
  assert.equal(prepared.items.length, 1);
  assert.equal(prepared.receipts?.length, 2);
  assert(!JSON.stringify(prepared).includes('speech'));
  const next = due + 300000;
  for (const patch of [
    { title: 'Something else' },
    { abstract: 'Speech synthesis' },
    { categories: ['cs.AI'] },
    { published: observed - 49 * 3600000 },
  ]) {
    const skipped = preparePapers(
      rules,
      sources,
      snapshots.map((s) => ({ ...s, items: [{ ...paper, ...patch }] })),
      next,
    );
    assert.equal(skipped.items.length, 0);
    assert(!skipped.coverage);
  }
  const changed = preparePapers(rules, sources, [snapshots[0], { ...snapshots[1], items: [{ ...paper, title: 'Different' }] }], next);
  assert.equal(changed.coverage?.reason, 'unverified');
  changeProgram(h, job.id, 'resume', due);
  send(prepared);
  assert.deepEqual((await run(due)).review, [prepared.items[0].id]);
  const again = preparePapers(
    rules,
    sources,
    [...snapshots].reverse().map((s) => ({ ...s, observed: next })),
    next,
  );
  assert.notEqual(again.items[0].source, prepared.items[0].source);
  send({ ...prepared, ...again, due: next, captured: next });
  assert.deepEqual((await run(next)).review, []);
});

test('substitute receipts cannot impersonate a failed source, override local rules or consume another agent’s matches', async (t) => {
  const id = digest('candidate'),
    original = digest('unavailable'),
    filter = digest('filter');
  const options = { independent: true as const, alternative: { original, filter } };
  for (const agent of ['amber', 'violet']) {
    const { h, job, send, run, batch, due, bind, grant } = setup(t, agent, [id], options);
    const make = (at: number) => ({
      ...batch,
      filter,
      due: at,
      captured: at,
      receipts: [{ id, observed: at, revision: digest('revision') }],
      items: [{ id: digest('article'), source: id, expires: at + 60000, values: { eligible: 1 } }],
    });
    assert.throws(() => bind({ ...grant, policy: { ...grant.policy, alternative: { original: id, filter } } }));
    assert.throws(() => send({ ...make(due), filter: digest('wrong') }));
    assert.throws(() => send({ ...make(due), receipts: [{ ...make(due).receipts[0], id: original }] }));
    assert.throws(() => send({ ...make(due), items: [{ ...make(due).items[0], expires: due }] }));
    send(make(due));
    changeProgram(h, job.id, 'resume', due);
    const result = await run(due);
    assert.equal(result.originalCovered, false);
    assert.equal(result.delivery, false);
    assert.equal(result.status, 'alternative');
    assert.equal(result.review.length, 1);
    send(make(due + 300000));
    assert.equal((await run(due + 300000)).review.length, 0);
    send({ ...make(due + 600000), items: [], receipts: [], coverage: { expected: 1, received: 0, reason: 'missing' } });
    const absent = await run(due + 600000);
    assert.equal(absent.status, 'incomplete');
    assert.equal(absent.originalCovered, false);
    assert.equal(absent.review.length, 0);
    withdraw(controlVault(h), agent, original);
    assert.throws(() => send(make(due + 900000)));
  }
});

test('one expired supplemental headline cannot hide fresh matches or consume the expired story', async (t) => {
  const id = digest('local-news');
  const alternative = { original: digest('offline'), filter: digest('filter') };
  const { h, job, send, batch, due } = setup(t, 'maple', [id], { independent: true, alternative });
  const article = (name: string, expires: number) => ({ id: digest(name), source: id, expires, values: { eligible: 1 } });
  const submit = (at: number, lifetime: number, lag = 0) =>
    send({
      ...batch,
      filter: alternative.filter,
      due: at,
      captured: at - lag,
      receipts: [{ id, observed: at - lag, revision: digest('revision') }],
      items: [article('short', at + lifetime), article('long', at + 90000)],
    });
  const tick = async (at: number, delay = 0) => {
    await dispatch(h, 'timer', at + delay);
    const result = JSON.parse(String(workLog(h, job.id).find((r) => 'due' in r && r.due === at)?.result));
    assert.equal(result.originalCovered, false);
    assert.equal(result.reviewOnly, true);
    assert.equal(result.delivery, false);
    return result;
  };
  submit(due, 500);
  changeProgram(h, job.id, 'resume', due);
  const first = await tick(due, 500);
  assert.equal(first.status, 'alternative');
  assert.equal(first.expiredItems, 1);
  assert.deepEqual(first.review, [digest('long')]);
  submit(due + 300000, 0, 100);
  const second = await tick(due + 300000);
  assert.equal(second.expiredItems, 1);
  assert.deepEqual(second.review, []);
  submit(due + 600000, 5000);
  assert.deepEqual((await tick(due + 600000)).review, [digest('short')]);
  assert.equal((await tick(due + 900000)).status, 'missing');
});

test('supplemental review keeps stale captures, expired batches and incomplete coverage on hold', async (t) => {
  const id = digest('press');
  const alternative = { original: digest('community'), filter: digest('rules') };
  const { h, job, send, batch, due } = setup(t, 'spruce', [id, digest('other')], { independent: true, alternative });
  const make = (at: number, lag: number) => ({
    ...batch,
    filter: alternative.filter,
    due: at,
    captured: at - lag,
    coverage: { expected: 2, received: 1, reason: 'missing' as const },
    receipts: [{ id, observed: at - lag, revision: digest('capture') }],
    items: [1000, 2000].map((ms) => ({ id: digest(String(ms)), source: id, expires: at + ms, values: { eligible: 1 } })),
  });
  assert.throws(() => send(make(due, 60000)));
  send(make(due, 0));
  changeProgram(h, job.id, 'resume', due);
  await dispatch(h, 'timer', due + 1000);
  const partial = JSON.parse(String(workLog(h, job.id)[0].result));
  assert.equal(partial.status, 'incomplete');
  assert.deepEqual(partial.review, []);
  assert.deepEqual(partial.provisional, [digest('2000')]);
  assert.equal(partial.expiredItems, 1);
  send(make(due + 300000, 0));
  await dispatch(h, 'timer', due + 302000);
  const expired = JSON.parse(String(workLog(h, job.id).find((r) => 'due' in r && r.due === due + 300000)?.result));
  assert.equal(expired.status, 'expired');
  assert.equal(expired.originalCovered, false);
  assert.deepEqual(expired.review, []);
});

test('feed pacing respects provider deadlines across restart and recovers without fabricating a receipt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pace-'));
  const file = join(dir, 'test.db');
  const h = { agent: 'orchid', dir, db: new DatabaseSync(file) };
  try {
    const key = { agent: h.agent, profile: digest('profile'), account: digest('account'), source: digest('source') };
    const time = 1800000000000;
    const first = reserveFeed(h, key, 60000, time);
    assert.ok(first.ready);
    assert.equal(reserveFeed(h, key, 60000, time).ready, false);
    const deadline = finishFeed(h, key, first.ticket, { status: 429, retryAfter: '900' }, time + 123);
    assert.equal(deadline.next, time + 900123);
    assert.equal(deadline.failures, 1);
    assert.throws(() => finishFeed(h, key, first.ticket, { status: 200 }, time + 500));
    h.db.close();
    h.db = new DatabaseSync(file);
    const held = reserveFeed(h, key, 1000, deadline.next - 1);
    assert.deepEqual(held, { ready: false, next: deadline.next, reason: 'limited' });
    const second = reserveFeed(h, key, 60000, deadline.next);
    assert.ok(second.ready);
    const doubled = finishFeed(h, key, second.ticket, { status: 429, retryAfter: 'bad date' }, deadline.next);
    assert.equal(doubled.next, deadline.next + 120000);
    const third = reserveFeed(h, key, 60000, doubled.next);
    assert.ok(third.ready);
    const recovered = finishFeed(h, key, third.ticket, { status: 200 }, doubled.next);
    assert.equal(recovered.failures, 0);
    assert.equal(recovered.next, doubled.next + 60000);
    assert.equal(h.db.prepare("select count(*) n from sqlite_master where name in ('review_seen','review_inputs','native_runs')").get()?.n, 0);
  } finally {
    h.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('feed pacing fences abandoned attempts, isolates agents and honors absolute retry times', () => {
  const h = { agent: 'orchid', db: new DatabaseSync(':memory:'), dir: '' };
  try {
    const key = { agent: h.agent, profile: digest('profile'), account: digest('account'), source: digest('source') };
    const now = 1800000000000;
    const first = reserveFeed(h, key, 1000, now);
    assert.ok(first.ready);
    assert.throws(() => reserveFeed(h, { ...key, agent: 'amber' }, 1000, now));
    assert.throws(() => reserveFeed(h, key, 0, now));
    assert.equal(reserveFeed(h, { ...key, account: digest('other') }, 1000, now).ready, true);
    assert.equal(reserveFeed(h, { ...key, source: digest('other') }, 1000, now).ready, true);
    assert.equal(reserveFeed({ ...h, agent: 'amber' }, { ...key, agent: 'amber' }, 1000, now).ready, true);
    assert.equal(reserveFeed(h, key, 1000, now + 119999).ready, false);
    const retry = reserveFeed(h, key, 1000, now + 120000);
    assert.ok(retry.ready);
    assert.throws(() => finishFeed(h, key, first.ticket, { status: 200 }, now + 120000));
    assert.throws(() => finishFeed(h, { ...key, profile: digest('other') }, retry.ticket, { status: 200 }, now + 120000));
    assert.throws(() => finishFeed(h, key, retry.ticket, { status: 200 }, now));
    const date = new Date(now + 86400000).toUTCString();
    assert.equal(finishFeed(h, key, retry.ticket, { status: 503, retryAfter: date }, now + 121000).next, now + 86400000);
    const next = reserveFeed(h, key, 1000, now + 86400000);
    assert.ok(next.ready);
    const timeout = finishFeed(h, key, next.ticket, { status: 0 }, now + 86400000);
    assert.ok(timeout.next > now + 86400000);
    assert.equal(timeout.failures, 3);
  } finally {
    h.db.close();
  }
});

test('feed pacing CLI rejects unapproved providers and held windows across processes', (t) => {
  const source = digest('publisher');
  const { h, job } = setup(t, 'hazel', [source], { independent: true, alerts: true });
  writeFileSync(join(h.dir, 'companion.json'), JSON.stringify({ id: h.agent }));
  const invoke = (op: object, ok = true) => {
    const data = JSON.stringify({ agent: h.agent, program: job, source, ...op });
    const file = join(h.dir, 'request.json');
    writeFileSync(file, data);
    const result = spawnSync(process.execPath, ['scripts/preserve.ts', 'program', h.dir, h.agent, file, digest(data), '--offline-approved'], {
      encoding: 'utf8', timeout: 30000, env: { ...process.env, NOETREL_STRICT_AGENTS: '1' },
    });
    assert.equal(result.status === 0, ok, result.stderr);
    if (ok) return JSON.parse(result.stdout);
  };
  const reserve = { operation: 'reserve-feed', spacingMs: 60000 };
  invoke({ ...reserve, source: digest('foreign') }, false);
  const claim = invoke(reserve);
  assert.equal(claim.ready, true);
  const next = invoke({ operation: 'finish-feed', ticket: claim.ticket, result: { status: 429, retryAfter: '1800' } });
  assert.deepEqual(invoke(reserve), { ready: false, reason: 'limited', next: next.next });
  assert.equal(workLog(h, job.id).length, 0);
  withdraw(controlVault(h), h.agent, source);
  invoke(reserve, false);
});

test('seven signed observation types run through native review without writes to the observed service', async (t) => {
  const source = digest('room position'),
    owner = digest('verified owner'),
    region = digest('local region');
  const rules: Rule[] = [
    { kind: 'mirror' },
    { kind: 'reminder' },
    { kind: 'mention' },
    { kind: 'channel' },
    { kind: 'owner-alert', owner },
    { kind: 'warning', region },
    { kind: 'retention', retentionMs: 86400000 },
  ];
  for (const signal of rules) {
    const { h, job, batch, due, grant, send, run } = setup(t, 'maple', [source], { independent: true, signal });
    const base = { agent: h.agent, profile: grant.profile, account: batch.account, scope: batch.scope };
    const observed = due - 300;
    const pairs = {
      mirror: [
        { pending: true, quiet: false },
        { pending: true, quiet: true },
      ],
      reminder: [
        { replied: false, due: observed },
        { replied: true, due: observed },
      ],
      mention: [
        { direct: true, addressed: true, lastNotice: observed - 900000 },
        { direct: true, addressed: true, lastNotice: observed - 899999 },
      ],
      channel: [
        { room: source, verified: true, bot: false, control: false, author: owner },
        { room: source, verified: true, bot: true, control: false, author: owner },
      ],
      'owner-alert': [
        { owner, alert: true, quiet: false },
        { owner, alert: true, quiet: true },
      ],
      warning: [
        { region, severity: 3, expires: due + 1000 },
        { region: digest('elsewhere'), severity: 4, expires: due + 1000 },
      ],
      retention: [
        { lastUse: observed - 90000000, image: true, pinned: false, link: false },
        { lastUse: observed - 90000000, image: true, pinned: true, link: false },
      ],
    };
    const items = pairs[signal.kind].map((fields, i) => ({
      kind: signal.kind,
      ...fields,
      id: digest('event' + i),
      seen: false,
      at: observed,
    }));
    const snapshot = { ...base, id: source, observed, revision: digest('revision'), items } as Parameters<
      typeof prepareSignals
    >[3][number];
    const prepared = prepareSignals(base, signal, [source], [snapshot], batch.captured);
    assert.equal(prepared.items.length, 1);
    const item = prepared.items[0];
    const changed = { ...item, signal: { ...item.signal, facts: { ...item.signal.facts, seen: true } } };
    assert.throws(() => send({ ...batch, ...prepared, items: [changed] }));
    assert.throws(() => send({ ...batch, ...prepared, items: [{ ...item, signal: undefined }] }));
    assert.throws(() =>
      send({ ...batch, ...prepared, items: [{ ...item, signal: { ...item.signal, profile: digest('foreign') } }] }),
    );
    send({ ...batch, ...prepared });
    changeProgram(h, job.id, 'resume', due);
    const result = await run(due);
    assert.deepEqual(result.review, [item.id]);
    assert.equal(result.operation, signal.kind);
    assert(result.reviewOnly && result.delivery === false && result.apply === false);
    assert(!JSON.stringify(result).includes(items[0].id));
  }
});

test('missing rooms withhold reviews, recovery and restarts never duplicate them', async (t) => {
  const a = digest('east'),
    b = digest('west'),
    signal = { kind: 'mirror' } as const;
  const { h, job, batch, grant, due, run, send } = setup(t, 'beech', [a, b], { independent: true, signal });
  const base = { agent: h.agent, profile: grant.profile, account: batch.account, scope: batch.scope };
  const facts = { kind: signal.kind, id: digest('pending'), at: due - 60000, seen: false, pending: true, quiet: false };
  const snapshot = { ...base, id: a, revision: digest('rev'), items: [facts], observed: Date.now() };
  const prepared = prepareViaCli(h.dir, h.agent, {
    operation: 'prepare-signals',
    program: job,
    rules: base,
    snapshots: [snapshot],
  });
  assert.equal(prepared.coverage?.received, 1);
  send(prepared);
  changeProgram(h, job.id, 'resume', due);
  const partial = await run(due);
  assert.equal(partial.status, 'incomplete');
  assert.deepEqual(partial.review, []);
  assert.deepEqual(partial.missing, [b]);
  for (const step of [1, 2]) {
    const at = due + step * 300000;
    const full = prepareSignals(
      base,
      signal,
      [a, b],
      [
        { ...snapshot, observed: at },
        { ...snapshot, id: b, observed: at, items: [] },
      ],
      at,
    );
    send({ ...batch, ...full, captured: at, due: at });
    h.db.close();
    h.db = new DatabaseSync(join(h.dir, 'sara.db'));
    const result = await run(at);
    assert.deepEqual(result.review, step === 1 ? partial.provisional : []);
    assert.equal(result.status, step === 1 ? 'review' : 'clear');
  }
});

test('revoked speakers and expired warnings stay out of the review ledger', async (t) => {
  for (const kind of ['channel', 'warning'] as const) {
    const source = digest('room'),
      author = digest('speaker'),
      region = digest('region');
    const signal: Rule = kind === 'channel' ? { kind } : { kind, region };
    const { h, job, batch, grant, send, due, run } = setup(t, 'linden', [source], { independent: true, signal });
    const base = { agent: h.agent, profile: grant.profile, account: batch.account, scope: batch.scope };
    const item =
      kind === 'channel'
        ? { kind, author, room: source, verified: true, control: false, bot: false }
        : { kind, region, severity: 3, expires: due };
    const snapshot = {
      ...base,
      id: source,
      revision: digest('rev'),
      observed: batch.captured,
      items: [{ ...item, id: digest('item'), at: batch.captured, seen: false }],
    };
    const prepare = (row: typeof snapshot) => prepareSignals(base, signal, [source], [row], batch.captured);
    assert.throws(() => prepare({ ...snapshot, agent: 'another' }));
    assert.equal(prepare({ ...snapshot, items: [...snapshot.items, ...snapshot.items] }).items.length, 1);
    assert.throws(() => prepare({ ...snapshot, items: [...snapshot.items, { ...snapshot.items[0], seen: true }] }));
    assert.throws(() => prepare({ ...snapshot, items: [{ ...snapshot.items[0], seen: undefined } as any] }));
    send({ ...batch, ...prepare(snapshot) });
    if (kind === 'channel') withdraw(controlVault(h), h.agent, author);
    changeProgram(h, job.id, 'resume', due);
    const report = await run(due);
    if (kind === 'channel') assert.equal(report.status, 'withdrawn');
    else {
      assert.equal(report.expiredItems, 1);
      assert.equal(report.status, 'expired');
    }
    assert.deepEqual(report.review, []);
    assert.equal(h.db.prepare('select count(*) n from review_seen').get()?.n, 0);
  }
});
