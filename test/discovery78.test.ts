import { compileWork } from '../src/preservation/qualification.ts';
import { rehearse } from '../src/preservation/rehearsal.ts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { digest } from '../src/preservation/vault.ts';
test('job approvals survive heartbeat but bind helper imports, cadence and repeat limit', async (t) => {
  const py = ['python3', 'python3.12', 'python3.11', 'python'].find(
    (x) => spawnSync(x, ['-I', '-B', '-c', 'import sys;sys.exit(sys.version_info < (3,10))']).status === 0,
  );
  if (!py) return t.skip('Python unavailable');
  const dir = mkdtempSync(join(tmpdir(), 'workflow78-'));
  t.after(() => rmSync(dir, { recursive: true, maxRetries: 5, force: true }));
  for (const d of ['cron', 'scripts', 'plugins/garden']) mkdirSync(join(dir, d), { recursive: true });
  const put = (path: string, s: string) => {
    writeFileSync(join(dir, path), s);
    return digest(s);
  };
  put('scripts/grow.py', '# /Users/example\nfrom helper import load as use\nuse("soil")');
  put('scripts/helper.py', 'from importlib import import_module\ndef load(name): return import_module(f"garden.{name}")');
  const files = {
    'soil.py': put('plugins/garden/soil.py', 'from . import rain\nraise Exception()'),
    'rain.py': put('plugins/garden/rain.py', 'from . import gauge\ndef alert(): send_message("hello")'),
    'gauge.py': put('plugins/garden/gauge.py', 'level=3'),
    '__init__.py': put('plugins/garden/__init__.py', 'ok=True'),
  };
  const plan = {
    agent: 'orchid',
    installation: digest('local'),
    profile: digest('one'),
    roots: [{ alias: 'garden', module: 'helper', loader: 'load', files }],
  };
  const j = {
    id: 'one',
    deliver: 'local',
    script: 'grow.py',
    last_status: 'ok',
    next_run_at: 3,
    repeat: { times: 10, completed: 2 },
    schedule: { minutes: 5 },
  };
  let n = 0;
  const scan = (bad = false) => {
    const dest = join(dir, 'report' + n++);
    put('cron/jobs.json', JSON.stringify([j]));
    put('review.json', JSON.stringify(plan));
    const result = spawnSync(py, ['-I', '-B', 'scripts/discover-workflows.py', 'mapped', dir, dest, join(dir, 'review.json')]);
    if (bad) {
      assert.notEqual(result.status, 0);
      assert.equal(existsSync(dest), false);
      return;
    }
    assert.equal(result.status, 0, result.stderr?.toString());
    return JSON.parse(readFileSync(dest, 'utf8'));
  };
  const unrelated = put('scripts/other.py', 'unused=True');
  const before = scan();
  const job = before.jobs[0],
    start = Date.UTC(2024, 0, 1);
  const approve = (module: string) =>
    compileWork(before, {
      agent: 'orchid',
      revision: job.revision,
      inventory: before.fingerprint,
      reviewedFlags: job.flags,
      delivery: 'owner',
      purpose: 'Water garden',
      fallback: 'hold',
      inputs: ['seed'],
      permissions: ['notify', 'telegram'],
      writes: ['cursor', 'note'],
      effects: [{ kind: 'send', outcome: 'replace', approved: true, proof: digest('test'), channel: 'telegram', recipient: '42' }],
      program: {
        agent: 'orchid',
        source: job.id,
        id: 'garden',
        version: 1,
        action: 'notify',
        body: 'Water garden',
        input: { name: 'seed', revision: 1 },
        pipeline: { module, cursor: 'daily' },
        due: start,
        minutes: 5,
        until: start + 120000,
        limit: 1,
        route: { channel: 'telegram', recipient: '42', account: '31' },
      },
    });
  const result = await rehearse({
    agent: 'orchid',
    programs: [approve(files['rain.py'])],
    start,
    days: 1,
    events: [],
    scenario: {
      fields: [
        {
          agent: 'orchid',
          field: { kind: 'note', name: 'seed', revision: 1, when: start - 1, text: 'Moist soil', source: digest('seed') },
        },
      ],
    },
  });
  assert.equal(result.captured, 1);
  assert.equal(result.sent, 0);
  assert.throws(() => approve(unrelated));

  assert.equal(before.jobs[0].closure.length, 6);
  assert.ok(before.jobs[0].flags.includes('hiddenDelivery'));
  assert.ok(!before.jobs[0].flags.includes('primaryMarker'));
  Object.assign(j, { fire_claim: true, last_delivery_unverified: true, monitor_state: 3, failure_streak: 1 });
  j.last_status = 'failure';
  j.repeat.completed++;
  j.next_run_at = 8;
  const a = scan();
  assert.equal(a.fingerprint, before.fingerprint);
  assert.notEqual(a.observation, before.observation);
  j.repeat.times++;
  assert.notEqual(scan().fingerprint, before.fingerprint);
  j.repeat.times--;
  j.schedule.minutes = 10;
  assert.notEqual(scan().fingerprint, before.fingerprint);
  j.schedule.minutes = 5;
  plan.profile = digest('two');
  assert.notEqual(scan().fingerprint, before.fingerprint);
  const changed = put('plugins/garden/gauge.py', 'level=4');
  scan(true);
  files['gauge.py'] = changed;
  plan.profile = digest('one');
  assert.notEqual(scan().fingerprint, before.fingerprint);
  plan.roots[0].alias = '../garden';
  scan(true);
});
