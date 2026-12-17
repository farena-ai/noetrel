import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../src/preservation/vault.ts';
import { ingest, projection, putField, restoreTrial, controlVault } from '../src/preservation/programs.ts';
test('proof binds an outcome to its performing agent and ordered evidence roots', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'links77-')),
    db = new DatabaseSync(join(dir, 'sara.db')),
    agent = 'orchid',
    h = { agent, dir, db };
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const source = digest('rev'),
    when = Date.now() - 1000;
  const f = { name: 'seed', revision: 1, text: 'reviewed', kind: 'note' as const, source, when };
  putField(h, f);
  const scope = { agent, subject: digest('subject'), audience: digest('room'), profile: digest('profile') };
  const first = {
    ...scope,
    id: digest('a'),
    speaker: digest('person'),
    source,
    when,
    kind: 'receipt' as const,
    proof: digest('receipt'),
    performer: agent,
    parents: [],
    text: 'completed',
  };
  const second = { ...first, id: digest('b'), kind: 'proposal' as const, parents: [first.id], proof: undefined, performer: undefined };
  const run = digest('run'),
    batch = { agent, run, cursor: 0, records: [first, second] };
  assert.throws(() => ingest(h, { ...batch, records: [{ ...first, performer: 'topaz' }] }));
  assert.throws(() => ingest(h, { ...batch, records: [{ ...first, ...{ unexpected: true } }] }));
  ingest(h, batch);
  assert.deepEqual(projection(h, scope)[1].roots, [first.id]);
  assert.equal(projection(h, scope)[1].run, run);
  const id = digest('attachment'),
    path = join(dir, 'private-records', 'attachments');
  mkdirSync(path, { recursive: true });
  const bytes = controlVault(h).seal('synthetic content', id);
  writeFileSync(join(path, id), bytes);
  const trial = await restoreTrial(h, digest('test'), [{ id, hash: digest(bytes) }]);
  assert.equal(trial.backup, trial.restored);
  assert.equal(trial.attachments, 1);
  await assert.rejects(restoreTrial(h, digest('test'), [{ id, hash: id }]));
});
