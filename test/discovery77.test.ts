import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { digest } from '../src/preservation/vault.ts';
import { matrix } from '../src/preservation/qualification.ts';
test('shared scripts separate names from reachable effects and never invoke source code', (t) => {
  const py = ['python3', 'python3.12', 'python3.11', 'python'].find(
    (x) => spawnSync(x, ['-I', '-B', '-c', 'import sys;sys.exit(sys.version_info < (3,10))']).status === 0,
  );
  if (!py) return t.skip('Python 3.10+ unavailable');
  const dir = mkdtempSync(join(tmpdir(), 'audit77-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  for (const name of ['scripts', 'cron', 'services']) mkdirSync(join(dir, name));
  const jobs = ['first', 'second', 'third'].map((id) => ({
    id,
    script: id + '.py',
    deliver: 'local',
    schedule: { kind: 'interval', minutes: 5 },
  }));
  writeFileSync(join(dir, 'cron/jobs.json'), JSON.stringify(jobs));
  const file = (id: string, code: string) => writeFileSync(join(dir, 'scripts', id + '.py'), code);
  file('first', 'from common import publish as check\ncheck()');
  file('second', 'from common import read as check\ncheck()');
  file('third', 's="send_message"\nif False: send_message(s)');
  file('common', 'def publish():\n  notify_owner()\ndef read():\n  return 42\nraise RuntimeError()');
  const inspect = (n: string) => {
    const path = join(dir, n),
      r = spawnSync(py, ['-I', '-B', 'scripts/discover-workflows.py', 'review', dir, path]);
    assert.equal(r.status, 0);
    return JSON.parse(readFileSync(path, 'utf8'));
  };
  const a = inspect('before');
  assert.equal(a.jobs[0].deliveryEvidence, 'reachable call');
  assert.equal(a.jobs[1].deliveryEvidence, 'unresolved call');
  assert.equal(a.jobs[2].deliveryEvidence, 'text only');
  assert.ok(a.jobs.every((j: any) => j.flags.includes('hiddenDelivery')));
  file('common', 'def publish():\n  notify_owner(2)\ndef read():\n  return 42');
  const b = inspect('after');
  for (const i of [0, 1]) assert.notEqual(a.jobs[i].revision, b.jobs[i].revision);
});
test('external service requires a scoped writer, failure policy and matching evidence', () => {
  const id = digest('service'),
    revision = digest('revision'),
    v = digest('proof');
  const inv = { fingerprint: v, files: {}, jobs: [], services: [{ id, revision, flags: [], dependencies: [], status: 'waiting' }] };
  const c = {
    id,
    revision,
    status: 'external' as const,
    ownerReviewed: true,
    replacement: 'retain service',
    test: { expected: v, actual: v },
  };
  assert.ok(!matrix(inv, [c])[0].verified);
  const chosen = { ...c, external: { agent: 'orchid', writer: v, fallback: 'hold' as const, scope: v } };
  assert.ok(matrix(inv, [chosen])[0].verified);
  assert.ok(!matrix(inv, [{ ...chosen, revision: v }])[0].verified);
});
