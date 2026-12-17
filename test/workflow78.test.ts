import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateKeyPairSync } from 'node:crypto';
import { digest } from '../src/preservation/vault.ts';
import { enroll, changeProgram, drain, putField, controlVault } from '../src/preservation/programs.ts';
import { withdraw } from '../src/preservation/reasoning.ts';
import { replay } from '../src/preservation/qualification.ts';
const due = Date.UTC(2025, 0, 1),
  source = digest('daily');
function host(t: test.TestContext, agent = 'orchid') {
  const dir = mkdtempSync(join(tmpdir(), 'check78-')),
    db = new DatabaseSync(join(dir, 'sara.db'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, maxRetries: 6, force: true });
  });
  const h = { agent, db, dir };
  putField(h, { kind: 'note', name: 'input', source: digest('field'), revision: 1, when: due - 1, text: 'Water the jasmine ' + agent });
  return h;
}
const job = {
  agent: 'orchid',
  source,
  version: 1,
  id: 'morning',
  due,
  until: due + 600000,
  body: 'Garden reminder',
  limit: 5,
  action: 'notify' as const,
  route: { channel: 'telegram' as const, account: '31', recipient: '42' },
  input: { name: 'input', revision: 1 },
  pipeline: { module: digest('helper'), cursor: 'garden' },
};
test('reviewed helper commits cursor, note and one delivery even across replays and colliding ids', async (t) => {
  const a = host(t),
    b = host(t, 'topaz'),
    out: string[] = [];
  for (const h of [a, b]) {
    const p = { ...job, agent: h.agent };
    enroll(h, p);
    changeProgram(h, p.id, 'resume', due);
    const runtime = {
      ...h,
      send: async () => {
        out.push(h.agent);
      },
    };
    await Promise.all([drain(runtime, () => due), drain(runtime, () => due)]);
    assert.equal(h.db.prepare('select count(*) n from workflow_notes').get()?.n, 1);
    assert.ok(!readFileSync(join(h.dir, 'sara.db')).includes('Water the jasmine'));
    const m = await import('../src/preservation/effect-contract.ts');
    const state = m.inspectEffects(h, p.source);
    assert.equal(state.count, 1);
    assert.equal(state.acknowledged, 1);
    assert.throws(() => m.inspectEffects({ ...h, agent: 'foreign' }, p.source));
    withdraw(controlVault(h), h.agent, digest('field'));
    assert.equal(m.inspectEffects(h, p.source).available, 0);
  }
  assert.deepEqual(out, ['orchid', 'topaz']);
});
test('loss of receipt never retries a committed note and silent output cannot pass an effect contract', async (t) => {
  const h = host(t);
  enroll(h, job);
  changeProgram(h, job.id, 'resume', due);
  let count = 0;
  const rt = {
    ...h,
    send: async () => {
      count++;
      throw Error('lost');
    },
  };
  await drain(rt, () => due);
  await drain(rt, () => due + 1);
  assert.equal(count, 1);
  const m = await import('../src/preservation/effect-contract.ts');
  assert.equal(m.inspectEffects(h, source).acknowledged, 0);
  assert.throws(() => m.compareEffects([{ kind: 'send', value: digest('body') }], []));
  const fields = [
    {
      agent: h.agent,
      field: { kind: 'note' as const, name: 'input', source: digest('field'), revision: 1, when: due - 1, text: 'Garden' },
    },
  ];
  const report = await replay([job], due, 1, [], { fields });
  assert.equal(report.observations[0].pipelines[0].acknowledged, 1);
});
test('host adapter requires a fresh signed scoped request and verifies actual reviewed bytes', async (t) => {
  const m = await import('../src/preservation/host-adapter.ts');
  const h = host(t),
    key = () => {
      const kp = generateKeyPairSync('ed25519');
      return {
        pub: String(kp.publicKey.export({ format: 'pem', type: 'spki' })),
        priv: String(kp.privateKey.export({ format: 'pem', type: 'pkcs8' })),
      };
    };
  const a = key(),
    b = key(),
    now = Date.now();
  const request = {
    agent: h.agent,
    profile: digest('profile'),
    source,
    revision: digest('version'),
    operation: 'file-hash' as const,
    object: digest('blob'),
    issued: now,
    nonce: digest('once'),
  };
  const path = join(h.dir, request.object);
  writeFileSync(path, 'synthetic');
  const grant = { ...request, client: a.pub, expected: digest('synthetic'), until: now + 10000 };
  const msg = m.signRequest(request, a.priv);
  assert.throws(() => m.executeHost(h, grant, { ...msg, request: { ...request, object: '../danger' } }, b.priv, now));
  assert.throws(() => m.executeHost(h, grant, msg, b.priv, now + 60000));
  const result = m.executeHost(h, grant, msg, b.priv, now);
  assert.throws(() => m.executeHost(h, grant, msg, b.priv, now));
  assert.equal(m.verifyHost(request, result, b.pub, now), grant.expected);
  assert.throws(() => m.verifyHost({ ...request, agent: 'topaz' }, result, b.pub, now));
  assert.throws(() => m.verifyHost(request, result, a.pub, now));
});
