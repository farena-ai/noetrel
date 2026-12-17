import test from 'node:test';
import assert from 'node:assert/strict';
import { digest as id } from '../src/preservation/vault.ts';
import { decide, type Queue, type Decision } from '../src/preservation/recovery.ts';
import * as cert from '../src/preservation/certification.ts';
const agent = 'orchid',
  fingerprint = id('source'),
  subject = id('subject'),
  ref = id('row'),
  at = Date.now() - 100,
  profileKey = id('profile'),
  reviewer = id('reviewer');
const q: Queue = {
  agent,
  fingerprint,
  profileKey,
  directory: [subject],
  references: {},
  rules: [],
  counts: {},
  items: [
    {
      ref,
      subject,
      claim: 'Jasmine grows in April',
      when: at,
      reason: 'linked',
      scope: 'owner_private',
      sourceClass: 'direct',
      active: true,
      category: 'direct',
      uses: 0,
      batch: 'b',
      opposition: false,
      evidence: [],
      warnings: [],
    },
  ],
};
const entry: Decision = { agent, ref, fingerprint, action: 'admit', at };
test('only an individually admitted direct row becomes a reported destination record', () => {
  assert.equal(decide(q, []).records.length, 0);
  const item = decide(q, [entry]).records[0];
  assert.equal(item?.recordKey, ref);
  assert.equal(item?.interpretation, 'reported');
  assert.throws(() => decide({ ...q, items: [{ ...q.items[0], reason: 'withdrawn' }] }, [entry]));
  assert.throws(() => decide({ ...q, items: [{ ...q.items[0], scope: 'task_private' }] }, [entry]));
  assert.equal(cert.outcomesFor(q, [{ ...entry, action: 'retain' }], reviewer)[0].outcome, 'excluded');
});
test('an unregistered room subject must not turn into an individual through a global remap', () => {
  const mix = { ...q, items: [{ ...q.items[0], claim: '', subject: id('unknown'), reason: 'identity', aggregate: true }] };
  const review = JSON.stringify(requireNothing(mix));
  assert.throws(() =>
    decide(mix, [{ ...entry, action: 'confirm', target: subject, ownershipReview: id(review), correction: 'new claim' }]),
  );
});
import { resolveIdentity } from '../src/preservation/recovery.ts';
function requireNothing(x: Queue) {
  return resolveIdentity(x, x.items[0].subject, subject);
}
test('critical missing project can only be replaced in a separate reviewed task scope', () => {
  const old = { ...q, items: [{ ...q.items[0], claim: '', critical: true, reason: 'context', scope: 'task_private' }] };
  const d: Decision = { ...entry, action: 'replace-task', context: 'garden', correction: 'Confirm jasmine order' };
  const r = decide(old, [d]).records[0];
  assert.equal(r.scope, 'task');
  assert.equal(r.context, 'garden');
  assert.notEqual(r.id, ref);
  assert.throws(() => decide(old, [{ ...d, context: '' }]));
  assert.throws(() => decide({ ...old, items: [{ ...old.items[0], reason: 'withdrawn' }] }, [d]));
  assert.equal(cert.outcomesFor(old, [d], reviewer)[0].outcome, 'excluded');
});
test('a retained critical source cannot pass via a false destination receipt', async () => {
  const m = await import('../src/preservation/ledger78.ts');
  const row = { agent, profile: profileKey, id: ref, revision: id('revision'), critical: true };
  const result = m.evaluateTransfer([row], [{ ...row, disposition: 'sealed' }], []);
  assert.equal(result.openCritical, 1);
  assert.equal(result.ready, false);
  for (const field of ['profile', 'agent', 'revision', 'id'])
    assert.throws(() => m.evaluateTransfer([row], [{ ...row, [field]: id('foreign'), disposition: 'sealed' }], []));
  assert.throws(() => m.evaluateTransfer([row, row], [], []));
  assert.throws(() => m.evaluateTransfer([row], [{ ...row, disposition: 'installed' }], []));
});

test('old assertions survive as history without invented proof, exact document hints cannot cross people', async () => {
  const m = await import('../src/preservation/source-claims.ts');
  const old = {
    ...q.items[0],
    claim: '',
    reason: 'context',
    assertion: {
      text: 'Jasmine order',
      source: id('doc'),
      eventKeys: [],
      kind: 'consolidated assertion',
      updated: at,
      lastUsed: at,
      reinforcement: 4,
    },
  };
  const copy = { ...old, ref: id('copy') };
  const all = {
    ...q,
    items: [old, copy, { ...copy, subject: id('other'), ref: id('third') }, { ...old, ref: id('gone'), reason: 'withdrawn' }],
  };
  const a = m.sourceClaims(all);
  assert.equal(a[0].reinforcement, 4);
  assert.equal(a[0].related, 1);
  assert.equal(a[2].related, 0);
  assert.equal(a[0].evidence, 'assertion only');
  assert.equal(a[3].text, undefined);
  assert.equal(decide(all, []).records.length, 0);
});
