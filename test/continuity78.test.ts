import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { digest as id } from '../src/preservation/vault.ts';
import { continuityContext, verifiedEndpoint } from '../src/preservation/continuity.ts';
import { privateRecall } from '../src/preservation/recall.ts';
import { decide, type Queue, type Decision } from '../src/preservation/recovery.ts';
import { generateKeyPairSync } from 'node:crypto';
import { TRAITS } from '../src/traits.ts';
import { checkDials } from '../src/preservation/studio.ts';
import { validatePersona } from '../src/persona.ts';
const keys = generateKeyPairSync('ed25519'),
  priv = String(keys.privateKey.export({ type: 'pkcs8', format: 'pem' })),
  pub = String(keys.publicKey.export({ type: 'spki', format: 'pem' }));
test('three agents with colliding records, speakers and routes get independent installed evidence', async (t) => {
  const m = await import('../src/preservation/materialize.ts');
  const fingerprint = id('snapshot'),
    at = Date.now() - 500,
    subject = id('user'),
    ref = id('ref'),
    task = id('task'),
    profileKey = id('profile'),
    candidate = id('candidate');
  for (const agent of ['orchid', 'copper', 'topaz']) {
    const dir = mkdtempSync(join(tmpdir(), 'review78-')),
      db = new DatabaseSync(join(dir, 'sara.db'));
    t.after(() => {
      db.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const text = 'Jasmine flowers in April for ' + agent;
    const x = { subject, when: at, active: true, category: 'direct', uses: 0, batch: 'b', opposition: false, evidence: [], warnings: [] };
    const q: Queue = {
      agent,
      fingerprint,
      profileKey,
      directory: [subject],
      references: {},
      rules: [],
      counts: {},
      items: [
        { ...x, ref, claim: text, reason: 'linked', scope: 'owner_private' },
        { ...x, ref: task, claim: '', scope: 'task_private', critical: true, reason: 'context' },
      ],
    };
    const journal: Decision[] = [
      { agent, ref, at, action: 'admit', fingerprint },
      { agent, ref: task, at, action: 'replace-task', context: 'farm', correction: 'Review jasmine order ' + agent, fingerprint },
    ];
    const hosts = { agent, dir, db },
      links = {
        dm: { channel: 'telegram', account: '42' },
        chat: { channel: 'discord', account: '42' },
        signal: { channel: 'plugin-signal', account: '42' },
      };
    const plan = {
      agent,
      profileKey,
      candidate,
      providerApproved: true,
      links,
      rows: [
        { ref, audience: ['web', 'voice', ...Object.keys(links)], cue: 'Jasmine flowers' },
        { ref: task, audience: ['project'], cue: 'jasmine order' },
      ],
    };
    const approval = { ref: task, reason: 'replacement' as const, evidence: id('independent receipt'), reviewer: id('second'), at };
    const result = m.materializeReviewed(hosts, q, journal, { ...plan, resolutions: [approval] }, priv);
    assert.equal(result.report.recallable, 2);
    const foreign = id('another-profile');
    assert.throws(() => m.materializeReviewed(hosts, { ...q, profileKey: foreign }, journal, { ...plan, profileKey: foreign }, priv));
    const crossed = { ...plan, rows: plan.rows.map((x) => ({ ...x, cue: 'notavailable' })) };
    assert.throws(() => m.materializeReviewed(hosts, q, journal, crossed, priv));
    assert.equal(m.checkDestination(hosts, q, journal, plan).length, 2);
    assert.equal(result.report.openCritical, 0);
    assert.equal(m.verifyTransfer(q, journal, result, pub, candidate, id('first')).ready, true);
    assert.throws(() => m.verifyTransfer(q, journal, result, pub, candidate, approval.reviewer));
    assert.throws(() => m.verifyTransfer(q, journal, result, pub, id('other'), id('first')));
    const c = { channel: 'web', partner: null, mode: 'chat', private: true, workspace: '' };
    for (const [key, e] of Object.entries(links)) {
      const conv = { ...c, channel: e.channel, channelKey: e.account };
      assert.ok(
        continuityContext(
          db,
          dir,
          agent,
          conv,
          { verifiedAudience: verifiedEndpoint(e.channel, e.account) },
          'Jasmine',
          Date.now(),
        ).includes(text),
        key,
      );
      assert.equal(
        continuityContext(db, dir, agent, conv, { verifiedAudience: verifiedEndpoint(e.channel, '43') }, 'Jasmine', Date.now()),
        '',
      );
      assert.equal(continuityContext(db, dir, agent, conv, { verifiedAudience: e }, 'Jasmine', Date.now()), '');
    }
    assert.ok(continuityContext(db, dir, agent, c, { talk: true }, 'Jasmine', Date.now()).includes(text));
    assert.equal(continuityContext(db, dir, agent, { ...c, private: false }, { talk: true }, 'Jasmine', Date.now()), '');
    assert.equal(continuityContext(db, dir, 'another', c, {}, 'Jasmine', Date.now()), '');
    assert.equal(privateRecall(db, dir, agent, { ...c, mode: 'coding', workspace: 'other' }, {}, 'jasmine order', true), '');
    assert.equal(
      checkDials(validatePersona({ name: agent, age: 31, summary: 'Gardener', personality: [], background: [], speech: [] })).length,
      TRAITS.length,
    );
    const bad = structuredClone(result);
    bad.receipts = [];
    assert.throws(() => m.verifyTransfer(q, journal, bad, pub, candidate, id('first')));
    db.exec('delete from reviewed_context');
    assert.throws(() => m.checkDestination(hosts, q, journal, plan));
    assert.equal(decide(q, journal).records.length, 2);
  }
});

test('older reports stay reachable above the former per-audience ceiling and withdrawal survives reindex', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'large78-')),
    db = new DatabaseSync(join(dir, 'sara.db')),
    agent = 'orchid';
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, maxRetries: 5 });
  });
  const records = Array.from({ length: 2100 }, (_, i) => ({
    id: id('record' + i),
    scope: 'owner' as const,
    text: 'Citrine specimen' + i,
    when: new Date().toISOString(),
  }));
  const { installContinuity } = await import('../src/preservation/continuity.ts');
  const cards = records.map((r) => ({ id: r.id, source: r.id, kind: 'reported' as const, summary: r.text, audience: ['web'] }));
  const run = () => installContinuity(db, dir, agent, { agent, cards, links: {}, providerApproved: true }, records);
  run();
  const query = () => continuityContext(db, dir, agent, { channel: 'web', partner: null, mode: 'chat' }, {}, 'specimen0', Date.now());
  assert.match(query(), /specimen0/);
  const { withdraw } = await import('../src/preservation/reasoning.ts'),
    { controlVault } = await import('../src/preservation/programs.ts');
  withdraw(controlVault({ agent, db, dir }), agent, records[0].id);
  run();
  assert.equal(query(), '');
  assert.ok(!JSON.stringify(db.prepare('select * from reviewed_terms').all()).includes('specimen0'));
});
