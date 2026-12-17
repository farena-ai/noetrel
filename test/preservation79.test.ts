import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest as id } from '../src/preservation/vault.ts';
import { selectHistory } from '../src/preservation/reasoning.ts';
import { installContinuity, continuityContext } from '../src/preservation/continuity.ts';
import { nextDue, validateProgram, enroll, changeProgram, pulse, reviewState, type Program } from '../src/preservation/programs.ts';
import { decide, type Queue } from '../src/preservation/recovery.ts';
const now = Date.now() - 1000,
  agent = 'amber',
  profile = id('source'),
  subject = id('subject'),
  ref = id('row');
function setup(t: import('node:test').TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'profile79-')),
    db = new DatabaseSync(join(dir, 'sara.db'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 4 });
  });
  return { agent, dir, db };
}
const time = new Date(now).toISOString(),
  summary = 'green field fox';
test('exact reviewed memory survives five newer supersets without reviving expired evidence', () => {
  const item = { kind: 'reported', summary, when: time, expiry: now + 8000 };
  const rivals = Array.from({ length: 8 }, (_, i) => ({ ...item, summary: summary + ' ' + i, confidence: 1 }));
  assert.equal(selectHistory([...rivals, item], summary.toUpperCase(), now)[0].summary, summary);
  assert(!selectHistory([...rivals, { ...item, expiry: now }], summary, now).some((x) => x.summary === summary));
});
test('private-web card is absent from ordinary chat, other agents, voice and group audiences', (t) => {
  const h = setup(t),
    c = { channel: 'web', mode: 'chat', private: true, partner: null };
  const read = (who = agent, priv = true, opt = {}) => continuityContext(h.db, h.dir, who, { ...c, private: priv }, opt, summary, now + 1);
  const rows = [{ id: ref, text: summary, scope: 'owner' as const, when: time }];
  installContinuity(
    h.db,
    h.dir,
    agent,
    { agent, links: {}, providerApproved: true, cards: [{ id: ref, source: ref, summary, kind: 'reported', audience: ['private-web'] }] },
    rows,
  );
  assert(read().includes(summary));
  assert(!read('other'));
  assert(!read(agent, false));
  assert(!read(agent, true, { talk: true }));
  assert(!read(agent, true, { group: true }));
});
const program: Program = {
  agent,
  id: 'pulse',
  version: 1,
  source: id('job'),
  action: 'monitor',
  due: now,
  until: now + 86400000,
  limit: 48,
  minutes: 30,
  intervalFrom: 'completion',
  body: 'Check storage',
};
test('completion-relative intervals stay separate from fixed phase timers and use the completed clock', async (t) => {
  assert.equal(nextDue(program, now, now + 80000), now + 1880000);
  assert.equal(nextDue({ ...program, intervalFrom: undefined }, now, now + 80000), now + 1800000);
  assert.throws(() => validateProgram(agent, { ...program, minutes: undefined }));
  const h = setup(t);
  enroll(h, program);
  changeProgram(h, 'pulse', 'resume', now);
  await pulse({ ...h, finishedAt: () => now + 45000, handle: async () => 'ok' }, now);
  assert.equal(reviewState(h)[0].due, now + 1845000);
});
test('long identity preserves original bytes, private style selection, contextual holds and independent owner stores', async (t) => {
  const m = await import('../src/preservation/identity79.ts'),
    h = setup(t);
  const s = Array.from({ length: 105 }, (_, i) => 'Prefer vivid weather examples and everyday words ' + i + '.').join('\r\n');
  const request = { agent, profile, revision: id(s), sections: [104], approved: true };
  m.saveIdentity(h, s, request);
  assert.equal(m.restoreIdentity(h, profile), s);
  assert(m.styleNotes(h, 'weather').includes('104.'));
  assert(!m.styleNotes({ ...h, agent: 'elsewhere' }, 'weather'));
  assert.throws(() => m.saveIdentity(h, s, { ...request, profile: id('other') }));
  assert.throws(() => m.restoreIdentity({ ...h, agent: 'another' }, profile));
  assert(m.screenIdentity('Age: 15').blocked);
  assert.throws(() => m.saveIdentity(h, 'Age: 15', { ...request, revision: id('Age: 15'), sections: [0] }));
  assert.throws(() => m.saveIdentity(h, s + '!', request));
  const { withdraw } = await import('../src/preservation/reasoning.ts');
  const { controlVault } = await import('../src/preservation/programs.ts');
  withdraw(controlVault(h), agent, request.revision);
  assert.equal(m.styleNotes(h, 'weather'), '');
  assert.throws(() => m.restoreIdentity(h, profile));
  assert.throws(() => m.saveIdentity(h, s, { ...request, previous: request.revision }));
});
test('reconstruction requires exact session and verified author evidence, refuses conflicting and stale input', async () => {
  const m = await import('../src/preservation/history79.ts');
  const revision = id('rev'),
    fingerprint = id('source snapshot'),
    event = id('event'),
    actor = id('account');
  const q: Queue = {
    agent,
    profileKey: profile,
    fingerprint,
    counts: {},
    rules: [],
    references: {},
    directory: [subject],
    items: [
      {
        active: true,
        ref,
        subject,
        revision,
        category: 'marker',
        reason: 'context',
        scope: 'task_private',
        warnings: ['missing workspace'],
        batch: 'b',
        claim: '',
        uses: 0,
        when: now,
        evidence: [],
        opposition: false,
        assertion: {
          source: id('report'),
          kind: 'marker',
          text: summary,
          eventKeys: [event],
          updated: now,
          lastUsed: now,
          confidence: 0.58,
        },
      },
    ],
  };
  const source = {
    agent,
    profile,
    ref,
    revision,
    subject,
    event,
    actor,
    at: now,
    text: summary,
    session: 'example',
    role: 'user',
    scope: 'task_private',
    source: id('message'),
  };
  const session = { agent, profile, session: 'example', workspace: 'orchard', subject, source: id('calendar') };
  const binding = { agent, profile, subject, actor, first: now - 1, last: now + 100, approved: true, source: id('directory') };
  const bundle = { agent, profile, fingerprint, events: [source], sessions: [session], bindings: [binding] };
  const { queue, choices } = m.reconstruct(q, bundle);
  assert.equal(decide(queue, []).records.length, 0);
  const d = { agent, ref, fingerprint: queue.fingerprint, action: 'admit' as const, at: now, context: 'orchard' };
  const r = decide(queue, [d]).records[0];
  assert.equal(r.context, 'orchard');
  assert.equal(r.interpretation, 'reported');
  assert.equal(choices.length, 1);
  assert.throws(() => decide(q, [d]));
  for (const change of [{ role: 'assistant' }, { text: 'different' }, { subject: id('another') }, { revision: id('changed') }]) {
    const bad = m.reconstruct(q, { ...bundle, events: [{ ...source, ...change }] });
    assert.equal(bad.choices.length, 0);
  }
  assert.throws(() => m.reconstruct(q, { ...bundle, profile: id('foreign') }));
  assert.equal(m.reconstruct(q, { ...bundle, bindings: [binding, { ...binding, subject: id('foreign') }] }).choices.length, 0);
  assert.equal(m.reconstruct(q, { ...bundle, sessions: [session, { ...session, workspace: 'other' }] }).choices.length, 0);
});
test('reviewed eventless claims retain uncertainty without unlocking missing identity or task context', async (t) => {
  const m = await import('../src/preservation/history79.ts');
  const q: Queue = {
    agent,
    profileKey: profile,
    fingerprint: id('input'),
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
        category: 'marker',
        reason: 'unresolved',
        scope: 'owner_private',
        warnings: ['no citation'],
        batch: 'b',
        claim: '',
        uses: 0,
        when: now,
        evidence: [],
        opposition: false,
        assertion: { source: id('a'), kind: 'marker', text: summary, eventKeys: [], updated: now, lastUsed: now, confidence: 58 },
      },
    ],
  };
  const d = m.reportDecision(q, ref, now, 'percent');
  const r = decide(q, [d]).records[0];
  assert.equal(r.confidence, 0.58);
  const key = (await import('node:crypto')).generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const { materializeReviewed, checkDestination } = await import('../src/preservation/materialize.ts');
  const h = setup(t),
    plan = {
      agent,
      profileKey: profile,
      links: {},
      candidate: id('candidate'),
      rows: [{ ref, audience: ['private-web'], cue: summary }],
      providerApproved: true,
    };
  assert.throws(() => materializeReviewed(h, q, [d], { ...plan, rows: [{ ref, audience: ['web'], cue: summary }] }, key));
  materializeReviewed(h, q, [d], plan, key);
  assert.equal(checkDestination(h, q, [d], plan).length, 1);
  const body = continuityContext(
    h.db,
    h.dir,
    agent,
    { private: true, mode: 'chat', partner: null, channel: 'web' },
    {},
    summary,
    Date.now(),
  );
  assert(body.includes('0.58') && body.includes('reported'));
  assert.equal(r.interpretation, 'reported');
  assert.throws(() => m.reportDecision(q, ref, now, 'fraction'));
  for (const changed of [{ reason: 'identity' }, { scope: 'task_private' }, { active: false }, { critical: true }, { opposition: true }])
    assert.throws(() => decide({ ...q, items: [{ ...q.items[0], ...changed }] }, [d]));
});
test('adapter links service ownership, input digest, workflow and observed effects', async (t) => {
  const m = await import('../src/preservation/adapters79.ts'),
    h = setup(t);
  const service = { agent, profile, id: id('service'), revision: id('version'), root: id('root'), account: id('local'), enabled: true };
  const contract = {
    agent,
    profile,
    service: service.id,
    revision: service.revision,
    root: service.root,
    account: service.account,
    job: program.source,
    adapter: 'check-store' as const,
  };
  const request = { ...contract, at: now, expires: now + 300000 };
  const result = await m.runAdapter(h, request, [service], now);
  assert.equal(result.effects[0].kind, 'read');
  await assert.rejects(m.runAdapter(h, request, [service], now));
  await assert.rejects(m.runAdapter(h, { ...request, at: now + 1 }, [service, { ...service, agent: 'foreign' }], now + 1));
  await assert.rejects(m.runAdapter(h, { ...request, at: now + 2 }, [{ ...service, root: id('foreign') }], now + 2));
});
test('cursor commits only matching effects, rejects changed fields, wrong profiles and repeated progress', async (t) => {
  const { runAdapter } = await import('../src/preservation/adapters79.ts'),
    { putField } = await import('../src/preservation/programs.ts'),
    h = setup(t);
  const service = { agent, profile, id: id('service'), revision: id('version'), root: id('root'), account: id('local'), enabled: true };
  const field = {
    name: 'book',
    source: id('source'),
    revision: 1,
    text: summary,
    kind: 'note' as const,
    when: now,
    provenance: { profile, subject, speaker: subject, audience: id('private'), events: [ref], revision: id('rev') },
  };
  putField(h, field);
  const hash = (o: unknown) => id(JSON.stringify(o));
  const input = hash(field),
    job = program.source,
    stream = hash([hash([agent, profile]), job, field.name]);
  const request = {
    agent,
    profile,
    service: service.id,
    revision: service.revision,
    root: service.root,
    account: service.account,
    job,
    adapter: 'advance-cursor' as const,
    field: field.name,
    input,
    previous: 0,
    at: now,
    expires: now + 30000,
    expected: [
      { kind: 'read' as const, value: input },
      { kind: 'cursor' as const, value: hash([stream, 0, 1, input]) },
    ],
  };
  await assert.rejects(runAdapter(h, { ...request, expected: request.expected.slice(0, 1) }, [service]));
  await assert.rejects(runAdapter(h, { ...request, input: ref }, [service]));
  assert((await runAdapter(h, request, [service])).compared);
  await assert.rejects(runAdapter(h, { ...request, at: now + 1 }, [service]));
  await assert.rejects(runAdapter(h, { ...request, profile: subject, at: now + 1 }, [{ ...service, profile: subject }]));
  assert.equal(h.db.prepare('select count(*) n from local_effects').get()?.n, 1);
});
test('behavior qualification rejects missing pairs, leaked markers and crossed agent observations', async () => {
  const m = await import('../src/preservation/behavior79.ts');
  const item = {
    agent,
    profile,
    scenario: 'separation',
    channel: 'web',
    input: 'Who asked?',
    source: 'A gardener',
    candidate: 'A gardener',
    required: ['gardener'],
    forbidden: ['leak'],
  };
  assert(m.compareBehavior(agent, profile, [item]).passed);
  assert(!m.compareBehavior(agent, profile, [{ ...item, candidate: 'gardener leak' }]).passed);
  assert.throws(() => m.compareBehavior(agent, profile, [item, item]));
  assert.throws(() => m.compareBehavior(agent, profile, [{ ...item, agent: 'foreign' }]));
});
