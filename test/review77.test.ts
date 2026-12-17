import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { digest } from '../src/preservation/vault.ts';
import { sealQueue } from '../src/preservation/records.ts';
import { type Queue, decide } from '../src/preservation/recovery.ts';
import { reviewCenter, resumeReview } from '../src/preservation/review-center.ts';
import * as cert from '../src/preservation/certification.ts';
const agent = 'orchid',
  subject = digest('owner'),
  key = 'synthetic long recovery key for the test';
const card = {
  subject,
  scope: 'owner_private',
  revision: digest('row'),
  category: 'marker',
  uses: 0,
  reason: 'context',
  sourceClass: 'missing' as const,
  claim: '',
  when: 1,
  evidence: [],
  opposition: false,
  batch: digest('batch'),
  ref: digest('x'),
  warnings: [],
};
const q: Queue = {
  agent,
  fingerprint: digest('revision'),
  directory: [subject],
  rules: [],
  references: {},
  counts: { context: 2 },
  items: [
    { ...card, uses: 100 },
    { ...card, critical: true, ref: digest('y') },
  ],
};
test('critical rows outrank past uses, decisions persist across locks, filtered approval cannot move to another subject', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'review77-')),
    path = join(dir, 'journal');
  const { address, credential, server } = await reviewCenter(agent, key, sealQueue(agent, key, q), path);
  t.after(() => {
    server.close();
    server.closeAllConnections();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const post = (body: object) =>
    fetch(address + '/review', {
      method: 'POST',
      headers: { origin: address, 'content-type': 'application/json', 'x-review': credential },
      body: JSON.stringify({ index: 0, ...body }),
    });
  const first = await (await post({})).json();
  assert.equal(first.item.ref, digest('y'));
  assert.equal(first.inventory.total, 2);
  assert.equal(first.impact, 2);
  const a = { version: first.version, decision: { ref: first.item.ref, action: 'statement', correction: 'Enjoys pears' } };
  const result = await (await post(a)).json();
  assert.equal(result.done, 1);
  assert.equal((await post(a)).status, 403);
  const log = resumeReview(q, key, readFileSync(path));
  assert.equal(log.length, 1);
  assert.ok(log[0].at);
  assert.deepEqual(decide(q, log).records, decide(q, log, Date.now() + 86400000).records);
  assert.equal((await (await post({ pendingOnly: true })).json()).total, 1);
  assert.ok(!readFileSync(path).includes('Enjoys pears'));
});
test('decision digest must reflect the actual journal, revision, reviewer and held critical records', () => {
  const log = q.items.map((r) => ({ agent, fingerprint: q.fingerprint, action: 'retain' as const, ref: r.ref }));
  assert.equal(typeof cert.outcomesFor, 'function');
  const rows = cert.outcomesFor(q, log, digest('operator'));
  assert.equal(rows[1].critical, true);
  assert.equal(cert.reconcileDecisions(q, rows).critical, 1);
  assert.notEqual(rows[1].receipt, cert.outcomesFor(q, log, digest('another'))[1].receipt);
  assert.notEqual(rows[0].receipt, rows[1].receipt);
  assert.throws(() => cert.outcomesFor(q, log, ''));
});
