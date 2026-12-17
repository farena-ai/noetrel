import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { recoverIndex, decide } from '../src/preservation/recovery.ts';
import { digest } from '../src/preservation/vault.ts';
const now = Date.parse('2026-02-01T10:30:00Z');
function fixture(t: test.TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`create table persons(person_id);insert into persons values('one'),('two');
 create table raw_events(event_id,person_id,privacy_scope,content,created_at,metadata_json,role);
 create table person_facts(fact_id,person_id,privacy_scope,content,source_memory_id,evidence_event_ids_json,attribution_status,created_at,metadata_json);
 create table sessions(id,parent_session_id,workspace);
 insert into sessions values('summer',null,'orchard'),('autumn','summer','orchard'),('other',null,'coast');`);
  const meta = { session_id: 'autumn', workspace: 'orchard', role: 'user' };
  function event(text: string, info: unknown = meta, role = '', when = now - 1000, id = 'event') {
    db.prepare("insert into raw_events values(?,'one','task_private',?,?,?,?)").run(id, text, when, JSON.stringify(info), role);
  }
  function fact(text = 'Alex likes coffee', ids: string[] = [], info: unknown = meta, id = 'claim') {
    db.prepare("insert into person_facts values(?,'one','task_private',?,'consolidation',?,'active',?,?)").run(
      id,
      text,
      JSON.stringify(ids),
      now,
      JSON.stringify(info),
    );
  }
  return { db, meta, event, fact, review: () => recoverIndex(db, 'orchid', new Map(), now) };
}
test('speaker and task boundaries precede similarity and source selection', (t) => {
  const { meta, fact, event, review } = fixture(t);
  fact();
  for (const [i, fields] of [
    { role: 'assistant' },
    { role: 'tool' },
    { role: '' },
    { direction: 'outbound' },
    { is_derivative: true },
    { session_id: 'other' },
    { workspace: 'coast' },
    { person_id: 'two' },
    { is_bot: true },
  ].entries())
    event('Alex likes coffee', { ...meta, ...fields }, '', now - 10, 'e' + i);
  event('Alex likes coffee', meta, 'assistant');
  assert.equal(review().items[0].evidence.length, 0);
});
test('an unrelated negative never becomes a conflict or a forged context', (t) => {
  const { fact, event, review } = fixture(t);
  fact(undefined, ['event']);
  event('Alex likes coffee but does not drink it at night.');
  const q = review(),
    x = q.items[0];
  assert.equal(x.reason, 'explicit');
  const d = { agent: q.agent, ref: x.ref, fingerprint: q.fingerprint, action: 'accept' as const, proof: x.evidence[0].key };
  assert.throws(() => decide(q, [{ ...d, context: 'coast' }], now));
  assert.equal(decide(q, [{ ...d, context: 'orchard' }], now).records[0].context, 'orchard');
});
test('real disagreement is held even in an explicitly linked event', (t) => {
  const { fact, event, review } = fixture(t);
  fact(undefined, ['event']);
  event('Alex does not like coffee.');
  assert.equal(review().items[0].reason, 'conflict');
});
test('verified parent sessions allow a wider search without becoming citations', (t) => {
  const { meta, fact, event, review } = fixture(t);
  fact();
  event('Alex likes coffee', { ...meta, session_id: 'summer' }, '', now - 5 * 86400000);
  assert.equal(review().items[0].reason, 'candidate');
});
function temp(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'check76-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
test('scheduler local delivery cannot hide a helper that sends externally', (t) => {
  const py = (process.platform === 'win32' ? ['python'] : ['python3', 'python3.12', 'python3.11']).find(
    (x) => spawnSync(x, ['-I', '-B', '-c', 'import sys;sys.exit(sys.version_info < (3,10))']).status === 0,
  );
  if (!py) return t.skip('Python 3.10+ unavailable');
  const dir = temp(t);
  for (const d of ['scripts', 'cron']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'scripts', 'main.py'), 'import helper\nhelper.publish()');
  writeFileSync(join(dir, 'scripts', 'helper.py'), 'def publish():\n    send_telegram("hello")\n');
  writeFileSync(join(dir, 'cron', 'jobs.json'), JSON.stringify([{ id: 'one', script: 'main.py', deliver: 'local' }]));
  const out = join(dir, 'out.json');
  assert.equal(spawnSync(py, ['-I', '-B', 'scripts/discover-workflows.py', 'review', dir, out]).status, 0);
  const report = JSON.parse(readFileSync(out, 'utf8'));
  assert.ok(report.jobs[0].flags.includes('hiddenDelivery'));
  assert.equal(report.jobs[0].disposition, 'suspended');
});
import { reviewCenter, resumeReview } from '../src/preservation/review-center.ts';
import { sealQueue } from '../src/preservation/records.ts';
import { reconcileQueues, archivedContext, relationTo } from '../src/preservation/recovery.ts';
import { matrix, compileWork, replay, observeEffects } from '../src/preservation/qualification.ts';
import {
  type Program,
  dispatch,
  changeProgram,
  enroll,
  readField,
  putField,
  floor,
  mergeFloor,
  stopWork,
  reviewState,
  effects,
  controlVault,
} from '../src/preservation/programs.ts';
import { withdraw } from '../src/preservation/reasoning.ts';
import {
  signReview,
  outcomesFor,
  attest,
  handoff,
  certify,
  attestCapability,
  reconcileDecisions,
  type Observation,
} from '../src/preservation/certification.ts';
import { generateKeyPairSync, verify } from 'node:crypto';
import { validatePersona } from '../src/persona.ts';
import { TRAITS } from '../src/traits.ts';
test('owner stop suspends one ready job and ignores outside commands', (t) => {
  const old = process.env.NOETREL_STRICT_AGENTS;
  process.env.NOETREL_STRICT_AGENTS = '1';
  t.after(() => {
    if (old === undefined) delete process.env.NOETREL_STRICT_AGENTS;
    else process.env.NOETREL_STRICT_AGENTS = old;
  });
  const { db } = fixture(t),
    p = base(),
    h = { agent: p.agent, db, dir: temp(t) };
  enroll(h, p);
  changeProgram(h, p.id, 'resume', now);
  const app = {
    companionId: p.agent,
    dataDir: h.dir,
    store: { db, getConversation: () => ({ channel: 'web' }) },
    now: () => new Date(now),
  } as unknown as Parameters<typeof nativeOwnerTurn>[0];
  nativeOwnerTurn(app, 'example', '/workflow stop weekly', { group: true } as unknown as Parameters<typeof nativeOwnerTurn>[3]);
  assert.equal(reviewState(h)[0].state, 'ready');
  nativeOwnerTurn(app, 'example', '/workflow stop weekly', {});
  assert.equal(reviewState(h)[0].state, 'suspended');
});
test('route approval is specific to bot identity, provider endpoint, model and agent', () => {
  const p: Program = { ...base(), action: 'reflect', model: { provider: 'local', name: 'demo', tokens: 128 } };
  const provider = { id: 'local', baseUrl: 'http://localhost:5000', kind: 'openai-compatible', local: true };
  const endpoint = digest(JSON.stringify([p.agent, provider.id, provider.kind, provider.baseUrl, p.model!.name]));
  assert.equal(boundEndpoint(p, provider), false);
  p.model!.endpoint = endpoint;
  assert.ok(boundEndpoint(p, provider));
  assert.ok(!boundEndpoint(p, { ...provider, baseUrl: provider.baseUrl + '/other' }));
  assert.ok(!boundEndpoint({ ...p, agent: 'another' }, provider));
  assert.ok(!boundEndpoint({ ...p, model: { ...p.model!, name: 'another' } }, provider));
  const route = { channel: 'telegram' as const, account: '101', recipient: '202' };
  assert.ok(boundAccount(route, '101'));
  assert.ok(!boundAccount(route, '102'));
  assert.ok(!boundAccount({ ...route, account: undefined }, undefined));
});
import { boundAccount, boundEndpoint, draftMessages, nativeOwnerTurn } from '../src/preservation/runtime.ts';

test('review console rejects foreign origins and stale edits and resumes encrypted per agent', async (t) => {
  const dir = temp(t),
    file = join(dir, 'journal'),
    key = 'synthetic independent passphrase 76';
  const { fact, event, review } = fixture(t);
  fact(undefined, ['event']);
  event('Alex likes coffee');
  const q = review();
  const { address, credential, server } = await reviewCenter(q.agent, key, sealQueue(q.agent, key, q), file);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const html = await fetch(address);
  assert.equal(html.headers.get('cache-control'), 'no-store');
  assert.ok(html.headers.get('content-security-policy')?.includes("frame-ancestors 'none'"));
  assert.ok(html.headers.get('content-security-policy')?.includes("connect-src 'self'"));
  const body = await html.text();
  assert.ok(body.includes("mode:'same-origin'") && body.includes("redirect:'error'") && body.includes("credentials:'omit'"));
  assert.ok(!body.includes(credential) && !body.includes('Alex'));
  const post = (data: object, origin = address, code = credential) =>
    fetch(address + '/review', {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json', 'X-Review': code },
      body: JSON.stringify({ index: 0, ...data }),
    });
  assert.equal((await post({}, 'https://example.org')).status, 403);
  assert.equal((await post({}, address, 'bad')).status, 403);
  const first = await (await post({})).json();
  assert.equal(first.item.reason, 'explicit');
  const edit = { version: first.version, decision: { action: 'accept', ref: first.item.ref, proof: first.item.evidence[0].key } };
  const saved = await (await post(edit)).json();
  assert.equal(saved.done, 1);
  assert.equal((await post(edit)).status, 403);
  const blob = readFileSync(file);
  assert.equal(blob.includes('Alex'), false);
  assert.equal(resumeReview(q, key, blob).length, 1);
  assert.throws(() => resumeReview({ ...q, agent: 'topaz' }, key, blob));
  const undone = await (await post({ version: saved.version, decision: { ref: first.item.ref, action: 'undo' } })).json();
  assert.equal(undone.done, 0);
});
test('inventory changes, deletions and held ownership cannot carry prior approvals', (t) => {
  const { fact, event, review, db } = fixture(t);
  event('Alex likes coffee');
  fact(undefined, ['event']);
  const first = review();
  db.exec("update raw_events set content='Alex likes tea'");
  const second = review();
  assert.equal(reconcileQueues(first, second).changes[0].state, 'changed');
  assert.throws(() => reconcileQueues(first, { ...second, agent: 'other' }));
  db.exec('delete from person_facts');
  assert.equal(reconcileQueues(first, review()).changes[0].state, 'removed');
  assert.throws(() => reconcileDecisions(first, []));
});
test('archive maps require exact source revision and explicit witnessed facts within one workspace', (t) => {
  const { db, event, fact, review } = fixture(t);
  fact(undefined, [], {});
  event('Alex likes coffee');
  const x = review().items[0];
  assert.equal(x.reason, 'context');
  const rev = digest('source'),
    link = { ref: x.ref, revision: x.revision!, ownerReviewed: true, session: 'autumn', events: ['event'] };
  const plan = {
    agent: 'orchid',
    database: rev,
    sessions: [{ id: 'autumn', person: 'one', workspace: 'orchard', scope: 'task_private' as const, revision: digest('body') }],
    links: [link],
  };
  assert.throws(() => archivedContext('orchid', digest('other'), plan));
  const run = () => recoverIndex(db, 'orchid', new Map(), now, rev, archivedContext('orchid', rev, plan));
  assert.equal(run().items[0].reason, 'explicit');
  db.exec("update person_facts set content='changed'");
  assert.throws(run);
});
test('shared account, missing session, cycle, invalid role and incompatible recipient cannot lend evidence', (t) => {
  const { db, meta, event, fact, review } = fixture(t);
  fact(undefined, ['event']);
  event('Alex likes coffee', { ...meta, platform: 'discord', author_id: '77' });
  db.exec(
    "create table external_identities(platform,external_id,person_id,status);insert into external_identities values('discord','77','one','approved'),('discord','77','two','approved')",
  );
  assert.equal(review().items[0].evidence.length, 0);
  db.exec("update sessions set parent_session_id='autumn' where id='summer'");
  assert.equal(review().items[0].reason, 'binding');
});
test('numeric changes and uncertainty require judgment, partial overlap does not certify a claim', () => {
  assert.equal(relationTo('Alex booked 4 tickets', 'Alex booked 5 tickets'), 'different value');
  assert.equal(relationTo('Alex likes coffee', 'Alex used to like coffee'), 'change');
  assert.equal(relationTo('Alex likes coffee', 'Maybe Alex likes coffee'), 'weak');
  assert.equal(relationTo('Alex likes coffee', 'Sam does not like coffee'), 'weak');
});
const base = (agent = 'orchid'): Program => ({
  agent,
  source: digest('schedule'),
  body: 'Check garden',
  action: 'monitor',
  id: 'weekly',
  due: now,
  until: now + 86400000,
  version: 1,
  limit: 1,
  steps: ['integrity', 'checkpoint'],
});
test('native rehearsal runs real task, goal, maintenance, cursor and encrypted field steps', async () => {
  const p = base(),
    f = {
      agent: p.agent,
      field: { kind: 'note' as const, revision: 1, source: digest('note'), text: 'Remember the orchard', name: 'orchard', when: now },
    };
  const jobs: Program[] = [
    { ...p, action: 'task' },
    { ...p, id: 'project', action: 'project', source: digest('project') },
    {
      ...p,
      id: 'repair',
      action: 'maintain',
      source: digest('repair'),
      steps: ['inspect', 'consolidate', 'checkpoint'],
      input: { name: 'orchard', revision: 1 },
    },
  ];
  const a = await replay(jobs, now, 1, [], { fields: [f] });
  const observed = a.observations[0];
  assert.equal(observed.tasks.length, 1);
  assert.equal(observed.projects.length, 1);
  assert.equal(observed.maintenance, 1);
  assert.ok(observed.jobs.every((x) => x.checkpoints === 1));
  assert.equal(observed.unverified, 0);
  assert.equal(a.outbound, 0);
  const b = await replay(jobs, now, 1, [], { fields: [f] });
  assert.ok(observeEffects(a, b).matched);
  const c = await replay(jobs, now, 1, [], { fields: [{ ...f, field: { ...f.field, revision: 1, text: 'Changed orchard' } }] });
  assert.notEqual(c.trace, a.trace);
});
test('interrupted delivery never repeats and stays scoped on all three stores', async () => {
  const list = ['orchid', 'violet', 'topaz'].map((agent) => ({
    ...base(agent),
    action: 'notify' as const,
    route: { channel: 'telegram' as const, recipient: '44' },
  }));
  const run = await replay(list, now, 1, [], {
    outcomes: [
      { agent: 'violet', id: 'weekly', at: now, issue: 'after' },
      { agent: 'topaz', id: 'weekly', at: now, issue: 'before' },
    ],
  });
  assert.equal(run.outbound, 0);
  assert.deepEqual(
    run.observations.map((x) => x.sent),
    [1, 1, 0],
  );
  assert.deepEqual(
    run.observations.map((x) => x.jobs[0].state),
    ['completed', 'uncertain', 'uncertain'],
  );
  assert.deepEqual(
    run.observations.map((x) => x.jobs[0].checkpoints),
    [1, 0, 0],
  );
});
test('legacy outbound jobs require reviewed Telegram recipient and hidden sends cannot escape the contract', () => {
  const p: Program = { ...base(), action: 'notify', route: { channel: 'telegram', account: '123', recipient: '23' } };
  const job = { id: p.source, revision: digest('j'), flags: ['legacySendCall', 'hiddenDelivery'], destination: 'local' };
  const inv = {
    fingerprint: digest('inv'),
    files: {},
    jobs: [job],
    services: [{ id: digest('service'), status: 'running', revision: digest('service'), flags: [], dependencies: [] }],
  };
  const plan = {
    agent: p.agent,
    program: p,
    inventory: inv.fingerprint,
    revision: job.revision,
    reviewedFlags: job.flags,
    inputs: [],
    writes: ['checkpoint'],
    permissions: ['notify', 'checkpoint', 'integrity', 'telegram'],
    purpose: 'report',
    delivery: 'owner' as const,
    fallback: 'hold' as const,
  };
  assert.throws(() => compileWork(inv, plan));
  const effect = {
    kind: 'send' as const,
    outcome: 'replace' as const,
    approved: true,
    recipient: '23',
    channel: 'telegram',
    proof: digest('owner'),
  };
  assert.throws(() => compileWork(inv, { ...plan, effects: [{ ...effect, recipient: '24' }] }));
  assert.equal(compileWork(inv, { ...plan, effects: [effect] }).contract.revision, job.revision);
  assert.equal(matrix(inv).filter((x) => x.kind === 'service' && !x.verified).length, 1);
});
test('every slider reaches isolated background drafts, no active provider is called', async () => {
  const p: Program = { ...base(), action: 'explore', model: { provider: 'local', name: 'demo', tokens: 128 } };
  const persona = validatePersona({
    name: 'Alex',
    age: 35,
    summary: 'Works in a garden',
    background: [],
    speech: [],
    personality: [],
    boundaries: [],
  });
  for (const d of TRAITS) {
    const prompts = Array.from({ length: 11 }, (_, v) =>
      [false, true]
        .map((work) => draftMessages({ ...p, work }, validatePersona({ ...persona, traits: { [d.id]: v } }), new Date(now))[0].content)
        .join('\n'),
    );
    assert.equal(new Set(prompts).size, 11, d.id);
  }
  const workOnly = validatePersona({ ...persona, traits: { banter: 10 } });
  assert.equal(draftMessages(p, workOnly, new Date(now))[0].content, draftMessages(p, persona, new Date(now))[0].content);
  assert.notEqual(
    draftMessages({ ...p, work: true }, workOnly, new Date(now))[0].content,
    draftMessages({ ...p, work: true }, persona, new Date(now))[0].content,
  );
  const a = await replay([p], now, 1, [], {
    models: [{ agent: p.agent, persona, provider: 'local', name: 'demo', response: 'Which tree grew the most?' }],
  });
  assert.equal(a.observations[0].jobs[0].state, 'completed');
  const b = await replay([p], now, 1, [], {
    models: [{ agent: 'other', persona, provider: 'local', name: 'demo', response: 'Something else' }],
  });
  assert.equal(b.observations[0].unverified, 1);
});
test('withdrawals and occurrence marks survive recovery without exposing unrelated keys', async (t) => {
  const { db } = fixture(t),
    dir = temp(t),
    p = base(),
    host = { dir, db, agent: p.agent };
  enroll(host, p);
  const before = floor(host),
    v = controlVault(host);
  v.set('unrelated', 'do not export');
  changeProgram(host, p.id, 'resume', now);
  await dispatch({ ...host, handle: async () => 'ok' }, 'timer', now);
  assert.equal(effects(host, p.id, now).length, 3);
  withdraw(v, p.agent, p.source);
  const after = floor(host);
  assert.equal(after.entries.length, 2);
  assert.ok(!JSON.stringify(after).includes('unrelated'));
  assert.ok(effects(host, p.id, now).every((e) => e.held));
  assert.equal(mergeFloor(host, before).count, 2);
  assert.throws(() => mergeFloor(host, { ...after, agent: 'violet' }));
});
test('cancellation invalidates pending checkpoints and cannot authorize a retry', async (t) => {
  const { db } = fixture(t),
    p = base(),
    h = { agent: p.agent, db, dir: temp(t) };
  enroll(h, p);
  changeProgram(h, p.id, 'resume', now);
  const run = dispatch({ ...h, handle: async () => new Promise<string>(() => {}) }, 'timer', now);
  assert.equal(stopWork(h, p.id), true);
  await run;
  assert.equal(reviewState(h)[0].state, 'uncertain');
  assert.equal(effects(h, p.id, now).length, 0);
});
test('single writer rehearsal rejects stale revocations, reordered transfer and in-flight delivery', () => {
  const hash = digest('example');
  const h = {
    source: hash,
    verifiedSource: hash,
    freshFloor: hash,
    restoredFloor: hash,
    backup: hash,
    restored: hash,
    sequence: ['freeze', 'drain', 'verify', 'candidate', 'release', 'resume'].map((op) => ({ op, pending: 0, unresolved: 0 })),
  } as Parameters<typeof handoff>[0];
  assert.equal(handoff(h).cutover, false);
  assert.throws(() => handoff({ ...h, restoredFloor: digest('other') }));
  h.sequence[1].pending = 1;
  assert.throws(() => handoff(h));
  h.sequence.reverse();
  assert.throws(() => handoff(h));
});

test('signed independent days, receipts and replay must match the candidate exactly', async (t) => {
  const { fact, event, review } = fixture(t);
  fact(undefined, ['event']);
  event('Alex likes coffee');
  const q = review(),
    id = digest('job'),
    revision = digest('fixture'),
    fingerprint = digest('manifest'),
    agent = q.agent;
  const hash = (v: unknown) => digest(JSON.stringify(v));
  const job = { id, revision, flags: [], destination: 'local' };
  const inventory = {
    fingerprint,
    files: { file: { id: digest('dependency'), digest: revision, flags: [], jobs: 1, uses: 1, register: [] } },
    jobs: [job],
  };
  const program = compileWork(inventory, {
    program: { ...base(), source: id, due: Date.parse('2024-01-01'), minutes: 1440, until: now + 86400000 * 2 },
    agent,
    inventory: fingerprint,
    revision,
    permissions: ['integrity', 'checkpoint', 'monitor'],
    reviewedFlags: [],
    purpose: 'Verify',
    delivery: 'none',
    inputs: [],
    writes: ['checkpoint'],
    fallback: 'hold',
  });
  const run: Parameters<typeof replay> = [[program], now, 1];
  const sample = await replay(...run);
  const choices = matrix(inventory).map((x) => ({
    id: x.id,
    revision,
    status: 'native' as const,
    replacement: 'monitor',
    ownerReviewed: true,
    test: { expected: hash([sample.trace]), actual: hash([sample.trace]) },
  }));
  const trials = [];
  for (const channel of ['web', 'voice', 'discord', 'telegram', 'plugin-signal'])
    for (const topic of [
      'personality',
      'recall',
      'identity',
      'correction',
      'tool',
      'privacy',
      'uncertainty',
      'relationship',
      'initiative',
      'workflow',
    ])
      for (const model of ['east', 'west']) {
        const baseline = {
          model: 'source',
          provider: 'synthetic',
          question: topic + channel,
          response: 'correct',
          required: ['correct'],
          forbidden: ['leak'],
        };
        trials.push({ topic, agent, channel, baseline, candidate: { ...baseline, model } });
      }
  const pair = () => {
    const keys = generateKeyPairSync('ed25519');
    return {
      pub: keys.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      priv: keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    };
  };
  const first = pair(),
    second = pair(),
    source = q.fingerprint,
    candidate = digest('new'),
    seed = '0'.repeat(64);
  const calc = (origin: 'source' | 'candidate', key: string) => {
    let previous = seed;
    return Array.from({ length: 7 }, (_, i) => {
      const started = Date.parse('2024-01-01') + i * 86400000;
      const obs: Observation = {
        agent,
        origin,
        revision: origin === 'source' ? source : candidate,
        inventory: fingerprint,
        day: new Date(started).toISOString().slice(0, 10),
        started,
        finished: started + 86400000,
        mode: 'observed',
        effects: [
          {
            job: id,
            revision,
            at: started,
            occurrence: hash([agent, id, 1, started]),
            state: id,
            audience: id,
            attachments: id,
            output: id,
            cursor: id,
            outcome: 'completed',
          },
        ],
        leaks: 0,
        unintended: 0,
        sent: 0,
        previous,
      };
      const item = attest(obs, key);
      previous = hash([obs, item.signature]);
      return item;
    });
  };
  const a = calc('source', first.priv),
    b = calc('candidate', second.priv);
  const days = a.map(({ record: r }) => ({ day: r.day, expected: hash(r.effects), observed: hash(r.effects), leaks: 0, unintended: 0 }));
  const reviewer = digest('operator');
  const journal = [
    {
      agent,
      fingerprint: q.fingerprint,
      ref: q.items[0].ref,
      action: 'accept' as const,
      proof: q.items[0].evidence[0].key,
      context: 'orchard',
    },
  ];
  const outcomes = outcomesFor(q, journal, reviewer);
  const data = {
    agent,
    inventory,
    choices,
    trials,
    persona: validatePersona({
      name: 'Alex',
      age: 30,
      summary: 'Collects stones',
      speech: [],
      personality: [],
      background: [],
      boundaries: [],
    }),
    source,
    candidate,
    allowances: [],
    facts: reconcileDecisions(q, outcomes),
    clinicalRequired: false,
    rollback: { backup: id, restored: id },
    days,
  };
  const recovery = {
    source,
    verifiedSource: source,
    freshFloor: id,
    restoredFloor: id,
    backup: id,
    restored: id,
    sequence: ['freeze', 'drain', 'verify', 'candidate', 'release', 'resume'].map((op) => ({ op, pending: 0, unresolved: 0 })),
  } as Parameters<typeof handoff>[0];
  const packet = {
    review: data,
    reviewer,
    journal,
    approval: '',
    source: a,
    candidate: b,
    outcomes,
    recovery,
    cases: [{ job: id, revision, run, expected: sample.trace }],
    attestations: choices.map((c) => attestCapability(data, c.id, first.priv)),
  };
  packet.approval = signReview(packet, first.priv);
  const check = () => certify(packet, q, first.pub, second.pub);
  const good = await check();
  const original = outcomes[0].receipt;
  outcomes[0].receipt = digest('unrelated');
  assert.ok((await check()).blockers.includes('reconciliation'));
  outcomes[0].receipt = original;
  assert.equal(good.cutover, false);
  assert.deepEqual(good.blockers, []);
  const outside = {
    agent,
    job: id,
    revision,
    scope: digest('scope'),
    writer: digest('writer'),
    version: 1,
    due: Date.parse('2024-01-01'),
    until: now + 86400000,
    minutes: 1440,
    expected: [{ kind: 'write' as const, value: id }],
    captured: [{ kind: 'write' as const, value: id }],
    sent: 0,
  };
  const externalReview = {
    ...data,
    inventory: { ...inventory, jobs: [{ ...job, schedule: { minutes: 1440 } }] },
    choices: choices.map((c) =>
      c.id !== id
        ? c
        : {
            ...c,
            status: 'external' as const,
            external: { agent, scope: outside.scope, writer: outside.writer, fallback: 'hold' as const },
            test: { expected: hash(outside), actual: hash(outside) },
          },
    ),
  };
  const other = {
    ...packet,
    review: externalReview,
    cases: [],
    external: [outside],
    attestations: externalReview.choices.map((c) => attestCapability(externalReview, c.id, first.priv)),
  };
  other.approval = signReview(other, first.priv);
  assert.deepEqual((await certify(other, q, first.pub, second.pub)).blockers, []);
  outside.captured = [];
  assert.equal((await certify(other, q, first.pub, second.pub)).status, 'blocked');
  b[2].record.effects[0].cursor = digest('tampered');
  packet.attestations.pop();
  packet.cases[0].expected = digest('copied');
  const bad = await check();
  for (const k of ['observation receipts', 'attestations', 'effect mismatch']) assert.ok(bad.blockers.includes(k));
});
test('wrapped Markdown references keep both line numbers and refuse stale bytes', (t) => {
  const { db } = fixture(t);
  db.exec(`create table memories(memory_id,content);insert into memories values('left','opening bracket'),('right','closing bracket');
 create table migration_imports(memory_id,source_key,source_metadata_json);
 insert into migration_imports values('left','n:0','{"source_path":"doc"}'),('mid','n:1','{"source_path":"doc"}'),('right','n:2','{"source_path":"doc"}');
 insert into person_facts values('doc','one','owner_private','Alex collects stones','mid','[]','active',${now},'{}');`);
  const doc = '# Heading\nopening bracket\n- Alex collects\n  stones\nclosing bracket';
  const q = recoverIndex(db, 'orchid', new Map([['doc', doc]]), now);
  const item = q.items[0];
  assert.equal(item.reason, 'anchored');
  assert.deepEqual(item.evidence[0].range, [3, 4]);
  const changed = recoverIndex(db, 'orchid', new Map([['doc', doc + '!']]), now);
  assert.notEqual(changed.fingerprint, q.fingerprint);
});
test('service inspection keeps process arguments private and marks dependent revisions stale', (t) => {
  const py = (process.platform === 'win32' ? ['python'] : ['python3', 'python3.12', 'python3.11']).find(
    (x) => spawnSync(x, ['-I', '-B', '-c', 'import sys;sys.exit(sys.version_info < (3,10))']).status === 0,
  );
  if (!py) return t.skip('Python 3.10+ unavailable');
  const dir = temp(t);
  for (const d of ['scripts', 'cron', 'manifests']) mkdirSync(join(dir, d));
  writeFileSync(join(dir, 'scripts', 'start.py'), 'import shared');
  const helper = join(dir, 'scripts', 'shared.py');
  writeFileSync(helper, 'print("unused")');
  writeFileSync(
    join(dir, 'cron', 'jobs.json'),
    JSON.stringify([
      { id: 1, script: 'start.py' },
      { id: 2, enabled: false },
    ]),
  );
  writeFileSync(
    join(dir, 'manifests', 'demo.plist'),
    '<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>example</string><key>KeepAlive</key><true/><key>ProgramArguments</key><array><string>/demo/scripts/start.py</string><string>secret-marker</string></array></dict></plist>',
  );
  const execute = (file: string) => {
    const out = join(dir, file);
    assert.equal(spawnSync(py, ['-I', '-B', 'scripts/discover-workflows.py', 'services', dir, out, join(dir, 'manifests')]).status, 0);
    const raw = readFileSync(out, 'utf8');
    assert.ok(!raw.includes('secret-marker'));
    return JSON.parse(raw);
  };
  const a = execute('a');
  assert.equal(a.services[0].dependencies.length, 2);
  assert.equal(a.inactive.length, 1);
  writeFileSync(helper, 'send_message("hello")');
  const b = execute('b');
  assert.notEqual(a.services[0].revision, b.services[0].revision);
  assert.notEqual(a.jobs[0].revision, b.jobs[0].revision);
});
