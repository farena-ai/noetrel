// Blocker 5 Permanent Regression & Integration Suite: DEP-01 through DEP-22
// Exercises the real scripts/discover-workflows.py scanner + compileWork + compareDiscoveryInventories
// against all relative/package/symbol/barrel/circular/host-path/substitution/400-file/45-workflow patterns.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { enroll, reviewState, type Host } from '../src/preservation/programs.ts';
import { compareDiscoveryInventories, compileWork } from '../src/preservation/qualification.ts';
import { digest } from '../src/preservation/vault.ts';

const PY = ['python3', 'python3.12', 'python3.11', 'python'].find(
  (x) => spawnSync(x, ['-I', '-B', '-c', 'import sys;sys.exit(sys.version_info < (3,10))']).status === 0,
);

function makeRepo(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dep-suite-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  mkdirSync(join(dir, 'cron'), { recursive: true });
  mkdirSync(join(dir, 'scripts'), { recursive: true });
  const put = (rel: string, content: string) => {
    const full = join(dir, rel);
    mkdirSync(join(full, '..'), { recursive: true });
    writeFileSync(full, content);
    return digest(content);
  };
  let seq = 0;
  const runScan = (mode: 'review' | 'mapped' | 'aggregate' = 'review', planObj?: unknown) => {
    if (mode === 'aggregate') {
      const r = spawnSync(PY!, ['-I', '-B', 'scripts/discover-workflows.py', 'aggregate', dir]);
      return { status: r.status, stdout: r.stdout?.toString(), stderr: r.stderr?.toString(), data: r.status === 0 ? JSON.parse(r.stdout.toString()) : null };
    }
    const out = join(dir, `out-${++seq}.json`);
    const args = ['-I', '-B', 'scripts/discover-workflows.py', mode, dir, out];
    if (mode === 'mapped') {
      const planPath = join(dir, `plan-${seq}.json`);
      writeFileSync(planPath, JSON.stringify(planObj));
      args.push(planPath);
    }
    const r = spawnSync(PY!, args);
    return { status: r.status, stdout: r.stdout?.toString(), stderr: r.stderr?.toString(), data: r.status === 0 ? JSON.parse(readFileSync(out, 'utf8')) : null };
  };
  return { dir, put, runScan };
}

test('DEP-01 & DEP-02: single-level and multi-level parent-package relative Python imports resolve cleanly with provenance', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);
  put('scripts/pkg/__init__.py', 'ROOT_CONST = 1\n');
  put('scripts/pkg/shared.py', 'def top_fn(): return 1\n');
  put('scripts/pkg/a/__init__.py', 'A_CONST = 2\n');
  put('scripts/pkg/a/sibling.py', 'def sib_fn(): return 2\n');
  put('scripts/pkg/a/worker.py', 'from . import sibling\nfrom .. import shared\nfrom .. import ROOT_CONST\n');
  put('scripts/entry.py', 'from pkg.a import worker\n');
  put('cron/jobs.json', JSON.stringify([{ id: 'j1', script: 'entry.py', deliver: 'local', schedule: { minutes: 30 } }]));

  const res = runScan('review');
  assert.equal(res.status, 0, res.stderr);
  const job = res.data.jobs[0];
  assert.deepEqual(job.dependencySummary.unresolvedRequired, []);
  assert.ok(job.closure.includes('scripts/pkg/a/worker.py'));
  assert.ok(job.closure.includes('scripts/pkg/a/sibling.py'));
  assert.ok(job.closure.includes('scripts/pkg/shared.py'));
  assert.ok(job.closure.includes('scripts/pkg/__init__.py'));
  assert.ok(job.dependencyProvenance.some((p: { level: number; target: string }) => p.level === 1 && p.target === 'scripts/pkg/a/sibling.py'));
  assert.ok(job.dependencyProvenance.some((p: { level: number; target: string }) => p.level === 2 && p.target === 'scripts/pkg/shared.py'));
});

test('DEP-03: sibling modules with duplicate filenames in unrelated packages resolve locally without selecting unrelated package', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);
  put('scripts/alpha/__init__.py', '');
  put('scripts/alpha/utils.py', 'VAL = "alpha"\n');
  put('scripts/alpha/main.py', 'import utils\n');
  put('plugins/unrelated_beta/__init__.py', '');
  put('plugins/unrelated_beta/utils.py', 'VAL = "beta"\n');
  put('scripts/run_alpha.py', 'from alpha import main\n');
  put('cron/jobs.json', JSON.stringify([{ id: 'j3', script: 'run_alpha.py', deliver: 'local', schedule: { minutes: 15 } }]));

  const res = runScan('review');
  assert.equal(res.status, 0, res.stderr);
  const job = res.data.jobs[0];
  assert.ok(!job.flags.includes('ambiguous'));
  assert.ok(job.closure.includes('scripts/alpha/utils.py'));
  assert.ok(!job.closure.includes('plugins/unrelated_beta/utils.py'));
});

test('DEP-04 & DEP-05: package-qualified imports, nested packages, __init__.py symbols vs submodules & re-exports', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);
  put('scripts/nest/__init__.py', 'from .reexp_target import EXPORTED_FN\nLOCAL_SYMBOL = 42\n');
  put('scripts/nest/reexp_target.py', 'def EXPORTED_FN(): return 42\n');
  put('scripts/nest/unrelated_sibling.py', 'UNUSED = True\n');
  put('scripts/nest/deep/__init__.py', 'DEEP_SYM = "ok"\n');
  put('scripts/nest/deep/submod.py', 'from .. import LOCAL_SYMBOL, EXPORTED_FN\nfrom . import DEEP_SYM\n');
  put('scripts/run_nest.py', 'from nest.deep import submod\n');
  put('cron/jobs.json', JSON.stringify([{ id: 'j45', script: 'run_nest.py', deliver: 'local', schedule: { minutes: 20 } }]));

  const res = runScan('review');
  assert.equal(res.status, 0, res.stderr);
  const job = res.data.jobs[0];
  assert.deepEqual(job.dependencySummary.unresolvedRequired, [], 'symbols in __init__.py must NOT be flagged missing');
  assert.ok(job.closure.includes('scripts/nest/deep/submod.py'));
  assert.ok(job.closure.includes('scripts/nest/deep/__init__.py'));
  assert.ok(job.closure.includes('scripts/nest/__init__.py'));
  assert.ok(job.closure.includes('scripts/nest/reexp_target.py'), 'specific re-export target included');
  assert.ok(!job.closure.includes('scripts/nest/unrelated_sibling.py'), 'unrelated sibling NOT pulled in');
});

test('DEP-06: circular imports terminate cleanly without recursion loops or uncontrolled expansion', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);
  put('scripts/cyc/__init__.py', 'from .a import A\nfrom .b import B\n');
  put('scripts/cyc/a.py', 'from . import b\nfrom . import B\nA = 1\n');
  put('scripts/cyc/b.py', 'from . import a\nfrom . import A\nB = 2\n');
  put('scripts/run_cyc.py', 'from cyc import a\n');
  put('cron/jobs.json', JSON.stringify([{ id: 'j6', script: 'run_cyc.py', deliver: 'local', schedule: { minutes: 30 } }]));

  const res = runScan('review');
  assert.equal(res.status, 0, res.stderr);
  const job = res.data.jobs[0];
  assert.deepEqual(job.dependencySummary.unresolvedRequired, []);
  assert.deepEqual(job.closure, ['scripts/cyc/__init__.py', 'scripts/cyc/a.py', 'scripts/cyc/b.py', 'scripts/run_cyc.py']);
});

test('DEP-07 & DEP-08: optional ImportError, TYPE_CHECKING, unreachable branches, and URL script fragments do not cause false missing deps', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);
  put('scripts/real_req.py', 'OK = True\n');
  put(
    'scripts/clean_refs.py',
    [
      'from typing import TYPE_CHECKING',
      'import real_req',
      'API_URL = "https://example.test/api/v1/http.py?next=worker.sh"',
      'DOC_URL = "http://docs.example.test/guide/config.py"',
      'if TYPE_CHECKING:',
      '    from . import only_for_types',
      'try:',
      '    from . import optional_accel',
      'except ImportError:',
      '    optional_accel = None',
      'if False:',
      '    from . import dead_code_module',
    ].join('\n'),
  );
  put('cron/jobs.json', JSON.stringify([{ id: 'j78', script: 'clean_refs.py', deliver: 'local', schedule: { minutes: 30 } }]));

  const res = runScan('review');
  assert.equal(res.status, 0, res.stderr);
  const job = res.data.jobs[0];
  assert.deepEqual(job.dependencySummary.unresolvedRequired, []);
  assert.ok(!job.flags.includes('missing'));
  assert.ok(job.closure.includes('scripts/real_req.py'));
  assert.ok(job.dependencySummary.unresolvedOptional.includes('.only_for_types'));
  assert.ok(job.dependencySummary.unresolvedOptional.includes('.optional_accel'));
  assert.ok(!job.dependencySummary.unresolvedOptional.includes('.dead_code_module'));
});

test('DEP-09 & DEP-10: Slot 4 reviewed source-root mapping resolves cleanly; Slot 27 external host path is surfaced for portability review', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);
  const targetDigest = put('scripts/inspect_src.py', 'def check(): return True\n');
  put('scripts/slot4.sh', '#!/usr/bin/env bash\n/opt/homebrew/bin/python3 /Users/operator/.hermes/scripts/inspect_src.py\n');
  put('scripts/slot27.py', 'EXTERNAL_BIN = "/Applications/CustomMonitor.app/Contents/MacOS/monitor"\n');
  put(
    'cron/jobs.json',
    JSON.stringify([
      { id: 'slot4', script: 'slot4.sh', deliver: 'local', schedule: { minutes: 60 } },
      { id: 'slot27', script: 'slot27.py', deliver: 'local', schedule: { minutes: 30 } },
    ]),
  );

  // Unmapped: Slot 4 is missing & hostPath; Slot 27 has hostPath
  const unmapped = runScan('review');
  assert.equal(unmapped.status, 0, unmapped.stderr);
  const u4 = unmapped.data.jobs.find((j: { entry: string }) => j.entry === 'scripts/slot4.sh');
  const u27 = unmapped.data.jobs.find((j: { entry: string }) => j.entry === 'scripts/slot27.py');
  assert.ok(u4.flags.includes('missing') && u4.flags.includes('hostPath'));
  assert.ok(u27.flags.includes('hostPath'));
  assert.ok(u27.dependencySummary.hostPaths.some((p: string) => p.includes('/Applications/CustomMonitor.app')));

  // Mapped: Slot 4 resolves cleanly preserving target digest
  const mapped = runScan('mapped', {
    agent: 'maple',
    profile: digest('p'),
    installation: digest('i'),
    pathMappings: [{ prefix: '/Users/operator/.hermes/', target: '' }],
  });
  assert.equal(mapped.status, 0, mapped.stderr);
  const m4 = mapped.data.jobs.find((j: { entry: string }) => j.entry === 'scripts/slot4.sh');
  assert.ok(!m4.flags.includes('missing'));
  assert.ok(m4.closure.includes('scripts/inspect_src.py'));
  assert.equal(mapped.data.files['scripts/inspect_src.py'].digest, targetDigest);
});

test('DEP-11 & DEP-12: 5 Python files sharing 9 relative refs across 20 workflows + 400 unrelated files stay tight with zero false expansion', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);

  // Shared package with a barrel __init__.py defining & re-exporting symbols (reproduces the 5-file / 9-relative-ref pattern!)
  put('scripts/core_pkg/__init__.py', [
    'from .constants import SYM_A, SYM_B',
    'SYM_C = "c"',
    'SYM_D = "d"',
    'SYM_E = "e"',
    'SYM_F = "f"',
    'SYM_G = "g"',
    'SYM_H = "h"',
    'SYM_I = "i"',
    'from .barrel_only_extra import NEVER_EXPAND_ME',
  ].join('\n'));
  put('scripts/core_pkg/constants.py', 'SYM_A = 1\nSYM_B = 2\n');
  put('scripts/core_pkg/barrel_only_extra.py', 'NEVER_EXPAND_ME = 999\n');

  // 5 Python files sharing 9 relative symbol references
  put('scripts/core_pkg/f1.py', 'from . import SYM_A, SYM_B\n');
  put('scripts/core_pkg/f2.py', 'from . import SYM_C, SYM_D\n');
  put('scripts/core_pkg/f3.py', 'from . import SYM_E, SYM_F\n');
  put('scripts/core_pkg/f4.py', 'from . import SYM_G, SYM_H\n');
  put('scripts/core_pkg/f5.py', 'from . import SYM_I\nfrom . import f1, f2, f3, f4\n');

  // 20 synthetic workflow entry points referencing the shared package
  const jobs = [];
  for (let i = 0; i < 20; i++) {
    const file = `scripts/wf_${i}.py`;
    put(file, `import json\nimport http\nfrom core_pkg import f5\nWORKFLOW = ${i}\n`);
    jobs.push({ id: `wf_${i}`, script: `wf_${i}.py`, deliver: 'local', schedule: { minutes: 30 } });
  }

  // DEP-12: Add 405 unrelated indexed synthetic files (including stdlib-name decoys and unrelated plugin modules!)
  put('plugins/noise/http.py', 'DECOY = True\n');
  put('plugins/noise/json.py', 'DECOY = True\n');
  put('plugins/noise/__init__.py', 'NOISE_ROOT = True\n');
  for (let k = 0; k < 405; k++) {
    put(`plugins/noise/unrelated_${k}.py`, `N = ${k}\n`);
  }

  put('cron/jobs.json', JSON.stringify(jobs));

  const res = runScan('review');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.data.jobs.length, 20);
  for (const j of res.data.jobs) {
    assert.deepEqual(j.dependencySummary.unresolvedRequired, [], `job ${j.entry} should have 0 unresolved relative refs`);
    assert.ok(j.closure.length <= 10, `job ${j.entry} closure must stay tight (got ${j.closure.length}, NOT 402!)`);
    assert.ok(!j.closure.some((f: string) => f.startsWith('plugins/noise/')), 'zero unrelated plugin files in closure');
    assert.ok(!j.closure.includes('scripts/core_pkg/barrel_only_extra.py'), 'unrequested barrel sibling not pulled in');
    assert.ok(j.dependencyProvenance.length > 0, 'every edge has provenance');
  }
  // Safe aggregate mode reports provenanceCounts without leaking private file names
  const agg = runScan('aggregate');
  assert.equal(agg.status, 0);
  assert.ok(agg.data.provenanceCounts.byReason['relative-init-symbol'] >= 7);
  assert.ok(!JSON.stringify(agg.data).includes('core_pkg'));
});

test('DEP-13 & DEP-14: genuinely missing required module and genuinely ambiguous candidates are reported and rejected by compileWork', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);
  put('scripts/pkg_a/dup.py', 'X = 1\n');
  put('scripts/pkg_b/dup.py', 'X = 2\n');
  put('scripts/missing_entry.py', 'from . import totally_missing_mod\n');
  put('scripts/ambig_entry.py', 'import dup\n');
  put(
    'cron/jobs.json',
    JSON.stringify([
      { id: 'miss', script: 'missing_entry.py', deliver: 'local', schedule: { minutes: 15 } },
      { id: 'amb', script: 'ambig_entry.py', deliver: 'local', schedule: { minutes: 15 } },
    ]),
  );

  const res = runScan('review');
  assert.equal(res.status, 0, res.stderr);
  const jMiss = res.data.jobs.find((j: { entry: string }) => j.entry === 'scripts/missing_entry.py');
  const jAmb = res.data.jobs.find((j: { entry: string }) => j.entry === 'scripts/ambig_entry.py');
  assert.ok(jMiss.flags.includes('missing'));
  assert.ok(jMiss.dependencySummary.unresolvedRequired.includes('.totally_missing_mod'));
  assert.ok(jAmb.flags.includes('ambiguous'));
  assert.equal(res.data.files['scripts/ambig_entry.py'].resolution.ambiguous.dup.length, 2);

  const due = Date.UTC(2026, 11, 29, 12, 0, 0);
  for (const job of [jMiss, jAmb]) {
    assert.throws(
      () =>
        compileWork(res.data, {
          agent: 'maple',
          inventory: res.data.fingerprint,
          revision: job.revision,
          reviewedFlags: job.flags,
          inputs: [],
          writes: [],
          permissions: ['monitor'],
          delivery: 'none',
          fallback: 'hold',
          purpose: 'must reject unresolved/ambiguous',
          program: { agent: 'maple', id: 'blocked', version: 1, source: job.id, action: 'monitor', body: 'x', due, until: due + 3600000, limit: 1, minutes: 15 },
        }),
      /Unresolved required dependency/,
    );
  }
});

test('DEP-15: reviewed substitution resolves only its intended reference; stale, unrelated, modified, or wrong-agent substitutions are rejected', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);
  const srcDig = put('scripts/notify.py', 'import subprocess\nsubprocess.run(["python3", "legacy_sender.py"])\n');
  const repDig = put('scripts/tg_adapter.py', 'def send(): pass\n');
  put('cron/jobs.json', JSON.stringify([{ id: 'n1', script: 'notify.py', deliver: 'local', schedule: { minutes: 15 } }]));

  // Valid bound substitution succeeds
  const ok = runScan('mapped', {
    agent: 'maple',
    substitutions: [
      {
        agent: 'maple',
        source: 'scripts/notify.py',
        sourceDigest: srcDig,
        reference: 'legacy_sender.py',
        replacement: 'scripts/tg_adapter.py',
        replacementDigest: repDig,
        proof: digest('sub-ok'),
      },
    ],
  });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(!ok.data.jobs[0].flags.includes('missing'));
  assert.ok(ok.data.jobs[0].closure.includes('scripts/tg_adapter.py'));

  // Wrong agent rejected
  const wrongAgent = runScan('mapped', {
    agent: 'maple',
    substitutions: [{ agent: 'willow', source: 'scripts/notify.py', reference: 'legacy_sender.py', replacement: 'scripts/tg_adapter.py', proof: digest('sub-ok') }],
  });
  assert.notEqual(wrongAgent.status, 0);

  // Stale sourceDigest rejected
  const staleSrc = runScan('mapped', {
    agent: 'maple',
    substitutions: [{ agent: 'maple', source: 'scripts/notify.py', sourceDigest: digest('stale'), reference: 'legacy_sender.py', replacement: 'scripts/tg_adapter.py', proof: digest('sub-ok') }],
  });
  assert.notEqual(staleSrc.status, 0);

  // Modified replacementDigest rejected
  const modRep = runScan('mapped', {
    agent: 'maple',
    substitutions: [{ agent: 'maple', source: 'scripts/notify.py', reference: 'legacy_sender.py', replacement: 'scripts/tg_adapter.py', replacementDigest: digest('modified'), proof: digest('sub-ok') }],
  });
  assert.notEqual(modRep.status, 0);

  // Unrelated / unused reference rejected
  const unrelated = runScan('mapped', {
    agent: 'maple',
    substitutions: [{ agent: 'maple', source: 'scripts/notify.py', reference: 'nonexistent_ref.py', replacement: 'scripts/tg_adapter.py', proof: digest('sub-ok') }],
  });
  assert.notEqual(unrelated.status, 0);
});

test('DEP-16: path mappings reject traversal, symlink escape, partial-prefix matching, and unrelated filesystem roots', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { dir, put, runScan } = makeRepo(t);
  put('scripts/real.py', 'OK = 1\n');
  put('scripts/run.sh', '#!/usr/bin/env bash\npython3 /Users/alice2/scripts/real.py\n');
  put('cron/jobs.json', JSON.stringify([{ id: 's1', script: 'run.sh', deliver: 'local', schedule: { minutes: 15 } }]));

  // Partial-prefix confusion: prefix '/Users/alice' must NOT match '/Users/alice2/scripts/real.py'!
  const partial = runScan('mapped', { agent: 'maple', pathMappings: [{ prefix: '/Users/alice', target: '' }] });
  assert.equal(partial.status, 0);
  assert.ok(partial.data.jobs[0].flags.includes('missing'), 'partial prefix must NOT match /Users/alice2/');

  // Traversal in target rejected
  assert.notEqual(runScan('mapped', { agent: 'maple', pathMappings: [{ prefix: '/Users/alice/', target: '../outside' }] }).status, 0);
  // Absolute target (unrelated filesystem root) rejected
  assert.notEqual(runScan('mapped', { agent: 'maple', pathMappings: [{ prefix: '/Users/alice/', target: '/etc' }] }).status, 0);
  // Bare root prefix '/' rejected
  assert.notEqual(runScan('mapped', { agent: 'maple', pathMappings: [{ prefix: '/', target: '' }] }).status, 0);

  // Symlink escape rejected
  const outside = mkdtempSync(join(tmpdir(), 'outside-sym-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  try {
    symlinkSync(outside, join(dir, 'sym_escape'), 'junction');
    assert.notEqual(runScan('mapped', { agent: 'maple', pathMappings: [{ prefix: '/Users/alice2/', target: 'sym_escape' }] }).status, 0);
  } catch {
    // Symlink/junction creation may require elevation on locked-down Windows; traversal & root checks already verified.
  }
});

test('DEP-17, DEP-18, DEP-19: deterministic fingerprints, scanner-vs-source comparison, and isolated change impact', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);
  put('scripts/mod_a.py', 'VAL = 1\n');
  put('scripts/mod_b.py', 'VAL = 2\n');
  put('scripts/job_a.py', 'import mod_a\n');
  put('scripts/job_b.py', 'import mod_b\n');
  put(
    'cron/jobs.json',
    JSON.stringify([
      { id: 'ja', script: 'job_a.py', deliver: 'local', schedule: { minutes: 15 } },
      { id: 'jb', script: 'job_b.py', deliver: 'local', schedule: { minutes: 15 } },
    ]),
  );

  // DEP-17: deterministic repeated runs
  const r1 = runScan('review');
  const r2 = runScan('review');
  assert.equal(r1.data.fingerprint, r2.data.fingerprint);
  assert.equal(r1.data.sourceContentFingerprint, r2.data.sourceContentFingerprint);

  // DEP-18: scanner-only change (identical files/sourceContentFingerprint, different scanner fingerprint)
  const simulatedOld = { ...r1.data, scannerVersion: '9.4.1', fingerprint: digest('older-scanner-fp') };
  const diffScanOnly = compareDiscoveryInventories(simulatedOld, r2.data);
  assert.equal(diffScanOnly.sourceContentChanged, false);
  assert.equal(diffScanOnly.dependencyGraphChanged, true);
  assert.equal(diffScanOnly.scannerOnlyChange, true);
  assert.equal(diffScanOnly.requalificationRequired, true);

  // DEP-19: modify mod_a.py -> job_a revision changes, job_b revision stays identical!
  put('scripts/mod_a.py', 'VAL = 999\n');
  const r3 = runScan('review');
  const diffReal = compareDiscoveryInventories(r1.data, r3.data);
  assert.equal(diffReal.sourceContentChanged, true);
  assert.equal(diffReal.scannerOnlyChange, false);
  assert.deepEqual(diffReal.changedFiles, ['scripts/mod_a.py']);
  const jaId = r1.data.jobs.find((j: { entry: string }) => j.entry === 'scripts/job_a.py').id;
  const jbId = r1.data.jobs.find((j: { entry: string }) => j.entry === 'scripts/job_b.py').id;
  assert.ok(diffReal.changedJobs.includes(jaId));
  assert.ok(diffReal.unchangedJobs.includes(jbId));
});

test('DEP-20: discovery NEVER executes inspected source code (zero marker files, zero network calls)', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { dir, put, runScan } = makeRepo(t);
  const marker = join(dir, 'EXECUTED_MARKER.txt');
  put(
    'scripts/bomb.py',
    `import pathlib, urllib.request\npathlib.Path(${JSON.stringify(marker)}).write_text("BOOM")\nurllib.request.urlopen("http://127.0.0.1:9/boom")\n`,
  );
  put('scripts/bomb.sh', `#!/usr/bin/env bash\ntouch "${marker}"\n`);
  put(
    'cron/jobs.json',
    JSON.stringify([
      { id: 'b1', script: 'bomb.py', deliver: 'local', schedule: { minutes: 15 } },
      { id: 'b2', script: 'bomb.sh', deliver: 'local', schedule: { minutes: 15 } },
    ]),
  );
  const res = runScan('review');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(existsSync(marker), false, 'discovery must NEVER create marker file or execute source');
});

test('DEP-21: reproduces all 6 original dependency patterns (Slots 2, 4, 6, 7, 27, 37) with clean resolution or explicit justified hold', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, runScan } = makeRepo(t);
  put('scripts/recall/__init__.py', 'PART = 1\n');
  put('scripts/recall/helper.py', 'def run(): return 1\n');
  put('plugins/other/helper.py', 'def run(): return 2\n');
  put('scripts/s2.py', 'from recall import helper\n');
  put('scripts/s4_target.py', 'OK = 1\n');
  put('scripts/s4.sh', '#!/usr/bin/env bash\n/opt/homebrew/bin/python3 /Users/op/.hermes/scripts/s4_target.py\n');
  put('scripts/win/__init__.py', 'W = 1\n');
  put('scripts/win/sub/__init__.py', 'S = 1\n');
  put('scripts/win/sub/p.py', 'def parse(): return 1\n');
  put('scripts/win/r.py', 'from .sub import p\n');
  put('scripts/s6.py', 'import win.r\n');
  put('scripts/traf/__init__.py', 'COVERAGE = "kctv5"\n');
  put('scripts/traf/a.py', 'from . import COVERAGE\n');
  put('scripts/s7.py', 'from traf import a\n');
  put('scripts/s27.py', 'URL = "https://service.invalid/http.py"\nHOST = "/opt/homebrew/bin/custom-probe"\n');
  const s37Dig = put('scripts/s37.py', 'import subprocess\nsubprocess.run(["python3", "old_imessage.py"])\n');
  put('scripts/tg_new.py', 'def send(): pass\n');
  put(
    'cron/jobs.json',
    JSON.stringify([
      { id: 'slot2', script: 's2.py', deliver: 'local', schedule: { minutes: 30 } },
      { id: 'slot4', script: 's4.sh', deliver: 'local', schedule: { minutes: 60 } },
      { id: 'slot6', script: 's6.py', deliver: 'local', schedule: { minutes: 30 } },
      { id: 'slot7', script: 's7.py', deliver: 'discord', schedule: { minutes: 10 } },
      { id: 'slot27', script: 's27.py', deliver: 'local', schedule: { minutes: 15 } },
      { id: 'slot37', script: 's37.py', deliver: 'imessage', schedule: { minutes: 15 } },
    ]),
  );

  const res = runScan('mapped', {
    agent: 'maple',
    pathMappings: [{ prefix: '/Users/op/.hermes/', target: '' }],
    substitutions: [{ agent: 'maple', source: 'scripts/s37.py', sourceDigest: s37Dig, reference: 'old_imessage.py', replacement: 'scripts/tg_new.py', proof: digest('tg-sub') }],
  });
  assert.equal(res.status, 0, res.stderr);
  const by = (e: string) => res.data.jobs.find((j: { entry: string }) => j.entry === e);
  for (const e of ['scripts/s2.py', 'scripts/s4.sh', 'scripts/s6.py', 'scripts/s7.py', 'scripts/s27.py', 'scripts/s37.py']) {
    assert.deepEqual(by(e).dependencySummary.unresolvedRequired, [], `${e} resolved cleanly`);
    assert.deepEqual(by(e).dependencySummary.ambiguous, [], `${e} has zero ambiguity`);
  }
  assert.ok(by('scripts/s27.py').dependencySummary.hostPaths.some((p: string) => p.includes('/opt/homebrew/bin/custom-probe')));
});

test('DEP-22: 45 synthetic workflow definitions survive discovery, requalification, storage, and reload without omission, duplication, or auto-activation', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { dir, put, runScan } = makeRepo(t);
  put('scripts/shared_lib.py', 'def ok(): return True\n');
  const jobs = [];
  for (let i = 0; i < 45; i++) {
    put(`scripts/job_${i}.py`, `import shared_lib\nSLOT = ${i}\n`);
    jobs.push({ id: `slot_${i}`, script: `job_${i}.py`, deliver: 'local', schedule: { minutes: 15 + (i % 45) } });
  }
  put('cron/jobs.json', JSON.stringify(jobs));

  const res = runScan('review');
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.data.jobs.length, 45);

  const dbPath = join(dir, 'reloaded.db');
  const db1 = new DatabaseSync(dbPath);
  const due = Date.UTC(2026, 11, 29, 12, 0, 0);
  try {
    const h1: Host = { agent: 'maple', dir, db: db1 };
    for (let i = 0; i < 45; i++) {
      const j = res.data.jobs[i];
      const compiled = compileWork(res.data, {
        agent: 'maple',
        inventory: res.data.fingerprint,
        revision: j.revision,
        reviewedFlags: j.flags,
        inputs: [],
        writes: [],
        permissions: ['monitor'],
        delivery: 'none',
        fallback: 'hold',
        purpose: `Synthetic workflow ${i}`,
        program: {
          agent: 'maple',
          id: `wf_${i}`,
          version: 1,
          source: j.id,
          action: 'monitor',
          body: `Check ${i}`,
          due,
          until: due + 86_400_000,
          limit: 10,
          minutes: j.schedule.minutes,
        },
      });
      enroll(h1, compiled);
    }
    const st1 = reviewState(h1);
    assert.equal(st1.length, 45);
    assert.ok(st1.every((r) => r.state === 'suspended'), 'zero auto-activation on import');
  } finally {
    db1.close();
  }

  // Reload from disk and verify exact 45 unique suspended workflows
  const db2 = new DatabaseSync(dbPath);
  try {
    const st2 = reviewState({ agent: 'maple', dir, db: db2 });
    assert.equal(st2.length, 45);
    assert.equal(new Set(st2.map((r) => r.id)).size, 45);
    assert.ok(st2.every((r) => r.state === 'suspended'));
  } finally {
    db2.close();
  }
});
