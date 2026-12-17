import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import * as jobs from '../src/preservation/programs.ts';
import { withdraw } from '../src/preservation/reasoning.ts';
import { digest } from '../src/preservation/vault.ts';
import { replay } from '../src/preservation/qualification.ts';
const at = Date.parse('2025-01-01'),
  agent = 'orchid';
function setup(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'actions77-')),
    db = new DatabaseSync(join(dir, 'sara.db'));
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const h = { dir, agent, db };
  jobs.putField(h, { name: 'seed', revision: 1, text: 'scoped', kind: 'note', source: digest('seed'), when: at });
  return h;
}
const scope = { profile: digest('profile'), subject: digest('subject'), audience: digest('room'), agent };
const root = {
  ...scope,
  id: digest('event'),
  speaker: digest('speaker'),
  source: digest('revision'),
  when: at,
  kind: 'report' as const,
  text: 'Alex likes climbing',
  parents: [],
};
const derived = { ...root, id: digest('next'), kind: 'proposal' as const, parents: [root.id], when: at + 1 };
const batch = { agent, run: digest('run'), cursor: 0, records: [root, derived] };
test('replay is idempotent, writes and cursor are atomic, a revoked root invalidates derived records', (t) => {
  const h = setup(t);
  assert.equal(typeof jobs.ingest, 'function');
  const result = jobs.ingest(h, batch);
  assert.equal(result.cursor, 1);
  assert.deepEqual(jobs.ingest(h, batch), result);
  assert.throws(() => jobs.ingest(h, { ...batch, records: [derived] }));
  assert.equal(jobs.projection(h, scope).length, 2);
  assert.equal(jobs.projection(h, { ...scope, audience: digest('other') }).length, 0);
  assert.throws(() => jobs.projection({ ...h, agent: 'topaz' }, scope));
  assert.ok(!readFileSync(join(h.dir, 'sara.db')).includes(root.text));
  withdraw(jobs.controlVault(h), agent, root.id);
  assert.equal(jobs.projection(h, scope).length, 0);
  assert.equal(jobs.repairEvidence(h).visible, 0);
});
test('a failed join rolls back the entire batch and corrections do not cross subjects', (t) => {
  const h = setup(t);
  assert.equal(typeof jobs.ingest, 'function');
  assert.throws(() => jobs.ingest(h, { ...batch, records: [root, { ...derived, subject: digest('someone') }] }));
  assert.equal(jobs.projection(h, scope).length, 0);
  assert.throws(() => jobs.ingest(h, { ...batch, records: [derived, root] }));
  jobs.ingest(h, batch);
  const changed = { ...root, id: digest('edit'), text: 'Alex stopped climbing', when: at + 5, supersedes: root.id };
  assert.throws(() => jobs.ingest(h, { agent, cursor: 0, run: digest('correction'), records: [changed] }));
  jobs.ingest(h, { agent, cursor: 1, run: digest('correction'), records: [changed] });
  assert.deepEqual(
    jobs.projection(h, scope).map((x) => x.id),
    [changed.id],
  );
  h.db.exec('delete from evidence_index');
  assert.equal(jobs.repairEvidence(h).visible, 1);
  assert.equal(jobs.projection(h, scope).length, 1);
});
test('encrypted restore exercise compares independent data, agent marks and attachments', async (t) => {
  const h = setup(t);
  assert.equal(typeof jobs.restoreTrial, 'function');
  const key = 'a separate long synthetic encryption phrase';
  const trial = await jobs.restoreTrial(h, key);
  assert.equal(trial.backup, trial.restored);
  assert.equal(trial.agent, agent);
  assert.ok(trial.tables > 0);
  await assert.rejects(jobs.restoreTrial({ ...h, agent: 'topaz' }, key));
});
test('dispatcher compares every expected occurrence and reports silent suppression separately', async () => {
  const p = {
    agent,
    id: 'weekly',
    version: 1,
    action: 'monitor' as const,
    source: digest('report'),
    body: 'Check garden',
    minutes: 5,
    limit: 288,
    due: at,
    until: at + 86400000,
  };
  const green = await replay([p], at, 1);
  assert.equal(green.coverage?.expected, 288);
  assert.equal(green.coverage.matched, true);
  const held = await replay([p], at, 1, [], { outcomes: [{ agent, id: p.id, at, issue: 'silent' }] });
  assert.ok(!held.coverage.matched);
  assert.equal(held.suppressed, 1);
});

test('scheduled index repair runs the real handler, disabled routes have no effect', async () => {
  const p: jobs.Program = {
    agent,
    id: 'refresh',
    version: 1,
    action: 'repair-index',
    source: digest('refresh'),
    body: 'Reconcile',
    limit: 1,
    due: at,
    until: at + 86400000,
  };
  const run = await replay([p], at, 1);
  assert.equal(run.actions, 1);
  assert.equal(run.observations[0].unverified, 0);
  assert.equal((await replay([p], at, 1, [], { outcomes: [{ agent, id: p.id, at, issue: 'deny' }] })).coverage.matched, false);
});
test('job audits include route, recipient, version and due time before a send with an ambiguous outcome', async (t) => {
  const h = setup(t);
  const p: jobs.Program = {
    agent,
    id: 'notice',
    version: 1,
    action: 'notify',
    route: { account: '12', channel: 'telegram', recipient: '123' },
    source: digest('notice'),
    body: 'Quiet',
    limit: 1,
    due: at,
    until: at + 86400000,
  };
  jobs.enroll(h, p);
  jobs.changeProgram(h, p.id, 'resume', at);
  let calls = 0;
  const host = {
    ...h,
    send: async () => {
      calls++;
      throw Error('lost');
    },
  };
  await jobs.pulse(host, at);
  await jobs.pulse(host, at + 60000);
  assert.equal(calls, 1);
  assert.equal(typeof jobs.deliveryHistory, 'function');
  const receipt = jobs.deliveryHistory(h, p.id);
  assert.equal(receipt[0].status, 'uncertain');
  assert.equal(receipt[0].destination, digest(JSON.stringify([agent, p.route])));
  assert.ok(!JSON.stringify(receipt).includes('Quiet'));
});

test('synchronized bursts drain fairly before advancing the simulated clock', async () => {
  const list = Array.from({ length: 11 }, (_, i) => ({
    agent,
    id: 'burst' + i,
    version: 1,
    source: digest('burst' + i),
    due: at,
    until: at + 60000,
    action: 'monitor' as const,
    body: 'Check garden',
    limit: 1,
  }));
  const result = await replay(list, at, 1);
  assert.equal(result.actions, 11);
  assert.equal(result.coverage.matched, true);
});
test('reply and retry paths cannot silently become separate sends', async (t) => {
  const { db, dir } = setup(t);
  const { schedule, runDue } = await import('../src/preservation/automation.ts');
  const a = { agent, db, dir };
  let sent = 0;
  schedule(db, agent, { id: 'one', kind: 'telegram', source: digest('route'), due: at, owner: 123, account: '321', text: 'Report' });
  await runDue(
    {
      ...a,
      sender: '322',
      owner: 123,
      send: async () => {
        sent++;
      },
    },
    at,
  );
  assert.equal(sent, 0);
});
