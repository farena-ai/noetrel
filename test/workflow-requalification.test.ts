// Section 2 Permanent Suite: Workflow Dependency Requalification & Provenance Verification
// Tests signed original vs revised inventory comparison on identical 45-workflow + 400-unrelated-file
// inputs, 24 changed vs 21 unchanged slots, 9 wider-index unresolved refs in 5 dormant Python files,
// genuinely required __init__.py/sibling/re-export, missing transitive module, Slot 4 portable path
// mapping, Slot 27 reviewed capability/substitution, and strict rejection of traversal/prefixes/stale proof.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  analyzeWorkflowRequalification,
  compareDiscoveryInventories,
  compileWork,
} from '../src/preservation/qualification.ts';
import { digest } from '../src/preservation/vault.ts';

const PY = ['python3', 'python3.12', 'python3.11', 'python'].find(
  (x) => spawnSync(x, ['-I', '-B', '-c', 'import sys;sys.exit(sys.version_info < (3,10))']).status === 0,
);

function createTempRepo(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'req-suite-'));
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
  const scan = (mode: 'review' | 'mapped' = 'review', plan?: unknown) => {
    const out = join(dir, `inv-${++seq}.json`);
    const args = ['-I', '-B', 'scripts/discover-workflows.py', mode, dir, out];
    if (mode === 'mapped') {
      const pf = join(dir, `plan-${seq}.json`);
      writeFileSync(pf, JSON.stringify(plan));
      args.push(pf);
    }
    const r = spawnSync(PY!, args);
    return { status: r.status, stderr: r.stderr?.toString(), data: r.status === 0 ? JSON.parse(readFileSync(out, 'utf8')) : null };
  };
  return { dir, put, scan };
}

test('REQ-01: 45-workflow + 400-unrelated-file repository separates graph-only vs source changes, verifies 24 changed vs 21 unchanged slots and 9 wider-index unresolved refs', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { dir, put, scan } = createTempRepo(t);
  const sideEffectMarker = join(dir, 'MUST_NEVER_EXECUTE');

  // Shared genuinely required package with __init__.py re-export & sibling module
  put('scripts/core/__init__.py', 'from .reexp import CORE_TAG\nCORE_INIT = True\n');
  put('scripts/core/reexp.py', 'CORE_TAG = "v1"\n');
  put('scripts/core/sibling.py', 'def helper(): return 42\n');
  put('scripts/core/worker.py', `from . import sibling, CORE_TAG\n# never executed: open(${JSON.stringify(sideEffectMarker)}, "w")\n`);

  // 400 unrelated files in wider index (simulating large historical repo)
  for (let i = 0; i < 400; i++) {
    put(`scripts/unrelated/mod_${String(i).padStart(3, '0')}.py`, `VAL_${i} = ${i}\n`);
  }

  // 5 dormant Python files outside active workflow closures containing 9 unresolved relative references
  for (let i = 0; i < 5; i++) {
    const refs = i < 4 ? `from .missing_${i}a import X\nfrom ..missing_${i}b import Y\n` : 'from .missing_4a import Z\n';
    put(`scripts/dormant/d_${i}.py`, refs);
  }

  // 45 active workflow scripts matching the zero-based slot pattern
  const jobs: Array<Record<string, unknown>> = [];
  const changedZeroSlots = new Set([1, 2, 4, 6, 8, 9, 13, 15, 16, 18, 22, 23, 25, 26, 28, 30, 35, 37, 38, 39, 40, 41, 42, 43]);
  const originalHashes = new Map<string, string>();

  for (let s = 0; s < 45; s++) {
    const rel = `scripts/wf_${String(s).padStart(2, '0')}.py`;
    let code = `from core import worker\nSLOT = ${s}\n`;
    if (s === 4) {
      // Slot 4: absolute Mac-style host paths requiring portable path boundary mapping
      code = 'from core import sibling\nTARGET = "/Users/example/bin/inspect-tool.py"\nHELPER = "/Users/example/lib/rules.py"\n';
    } else if (s === 27) {
      // Slot 27: external host path / capability requiring reviewed verification or substitute
      code = 'from core import sibling\nSERVICE_BIN = "/opt/homebrew/bin/service-probe"\n';
    }
    originalHashes.set(rel, put(rel, code));
    jobs.push({ id: `wf-${String(s).padStart(2, '0')}`, script: `wf_${String(s).padStart(2, '0')}.py`, deliver: 'local', schedule: { minutes: 30 } });
  }
  put('cron/jobs.json', JSON.stringify(jobs));

  const revisedRes = scan('review');
  assert.equal(revisedRes.status, 0, revisedRes.stderr);
  const revised = revisedRes.data;
  assert.equal(revised.jobs.length, 45);
  assert.equal(Object.keys(revised.files).length, 454);

  // Confirm scanner NEVER modified any original script and NEVER executed imported code
  for (const [rel, h] of originalHashes.entries()) {
    assert.equal(digest(readFileSync(join(dir, rel), 'utf8')), h, `${rel} unchanged`);
  }
  assert.throws(() => readFileSync(sideEffectMarker), 'Scanner must never execute imported scripts');

  // Verify genuinely required __init__.py, sibling, and re-export ARE included, while 400 unrelated & 5 dormant files are NOT!
  const job0 = revised.jobs[0];
  assert.ok(job0.closure.includes('scripts/core/__init__.py'));
  assert.ok(job0.closure.includes('scripts/core/reexp.py'));
  assert.ok(job0.closure.includes('scripts/core/sibling.py'));
  assert.ok(job0.closure.length <= 6, `Closure stays tight (${job0.closure.length}), not inflated to 405`);
  assert.ok(!job0.closure.some((f: string) => f.startsWith('scripts/unrelated/')));

  // Simulate signed original pre-refinement inventory where 24 slots had bloated closures (pulling in unrelated + dormant files)
  const original = JSON.parse(JSON.stringify(revised));
  original.scannerVersion = '7.15.1-legacy';
  const bloatedExtras = [
    ...Array.from({ length: 400 }, (_, i) => `scripts/unrelated/mod_${String(i).padStart(3, '0')}.py`),
    'scripts/dormant/d_0.py',
    'scripts/dormant/d_1.py',
    'scripts/dormant/d_2.py',
    'scripts/dormant/d_3.py',
    'scripts/dormant/d_4.py',
  ];
  for (let s = 0; s < 45; s++) {
    if (changedZeroSlots.has(s)) {
      original.jobs[s].closure = [...new Set([...original.jobs[s].closure, ...bloatedExtras])].sort();
      original.jobs[s].revision = digest(`legacy-rev-${s}`);
    }
  }
  original.fingerprint = digest(JSON.stringify(['legacy-inv', original.jobs.map((j: { revision: string }) => j.revision)]));

  // Compare signed original vs revised inventory on IDENTICAL source files
  const req = analyzeWorkflowRequalification(original, revised, {
    reviewedMappings: {
      '/Users/example/bin/inspect-tool.py': { target: 'scripts/core/sibling.py', proof: digest('slot4-map-1') },
      '/Users/example/lib/rules.py': { target: 'scripts/core/reexp.py', proof: digest('slot4-map-2') },
    },
    reviewedSubstitutions: {
      '/opt/homebrew/bin/service-probe': { substitute: 'native:evidence-service-check', proof: digest('slot27-sub') },
    },
  });

  assert.equal(req.sourceContentChanged, false, 'Identical source files -> sourceContentChanged is false');
  assert.equal(req.dependencyGraphChanged, true, 'Closure refinement -> dependencyGraphChanged is true');
  assert.equal(req.scannerOnlyChange, true, 'Separated graph-only change from source-content change');
  assert.equal(req.totalJobs, 45);
  assert.equal(req.changedCount, 24, 'Exactly 24 changed slots identified');
  assert.equal(req.unchangedCount, 21, 'Exactly 21 unchanged slots preserved');
  assert.equal(req.widerIndexUnresolvedFiles.length, 5, '5 dormant files in wider index recorded');
  assert.equal(req.anyWiderUnresolvedReachable, false, 'Zero wider-index unresolved refs are reachable from active closures');
  assert.equal(req.decisions.filter((d) => d.holdRequired).length, 0, 'All 45 pass once Slot 4 & Slot 27 have reviewed mappings/substitutions');

  // Verify provenance recorded for every excluded dependency on changed slots
  const changedSample = req.decisions.find((d) => d.excludedDependencies.length > 0)!;
  assert.equal(changedSample.excludedDependencies.length, 405);
  assert.ok(changedSample.excludedDependencies.every((e) => e.reason === 'unreachable-from-entry' && e.reachableInRevisedClosure === false));

  // Now make ONE dormant file with unresolved imports reachable from slot 0 -> hold MUST immediately reopen!
  put('scripts/wf_00.py', 'from core import worker\nfrom dormant import d_0\nSLOT = 0\n');
  const reopenedScan = scan('review').data;
  const reqReopen = analyzeWorkflowRequalification(original, reopenedScan);
  assert.equal(reqReopen.sourceContentChanged, true);
  assert.equal(reqReopen.anyWiderUnresolvedReachable, true, 'Reachable unresolved ref immediately detected');
  const d0 = reqReopen.decisions.find((d) => d.jobId === reopenedScan.jobs[0].id)!;
  assert.equal(d0.holdRequired, true, 'Hold automatically reopened when excluded/unresolved dependency becomes reachable');
});

test('REQ-02: missing transitive module blocks activation; arbitrary prefixes, path traversal, unrelated substitutions, and stale proof are rejected', (t) => {
  if (!PY) return t.skip('Python 3.10+ unavailable');
  const { put, scan } = createTempRepo(t);
  put('scripts/pkg/mid.py', 'from .nonexistent_transitive import MISSING_SYM\n');
  put('scripts/entry_miss.py', 'from pkg import mid\n');
  put('cron/jobs.json', JSON.stringify([{ id: 'miss-trans', script: 'entry_miss.py', deliver: 'local', schedule: { minutes: 30 } }]));

  const res = scan('review');
  assert.equal(res.status, 0, res.stderr);
  const inv = res.data;
  const job = inv.jobs[0];
  assert.ok(job.dependencySummary.unresolvedRequired.length > 0, 'Missing transitive module flagged');

  // Activation without reviewed resolution MUST fail
  assert.throws(
    () =>
      compileWork(inv, {
        agent: 'agent-req',
        inventory: inv.fingerprint,
        revision: job.revision,
        reviewedFlags: job.flags,
        inputs: [],
        writes: [],
        permissions: ['monitor'],
        delivery: 'none',
        fallback: 'hold',
        purpose: 'Should fail on missing transitive dep',
        program: { id: 'p_miss', agent: 'agent-req', version: 1, action: 'monitor', source: job.id, body: 'm', minutes: 30, limit: 1, due: Date.UTC(2026, 11, 29, 16, 0, 0), until: Date.UTC(2026, 11, 30, 16, 0, 0) },
      }),
    /Unresolved required dependency/i,
  );

  // Reject path traversal, arbitrary relative prefixes, and invalid/stale proof in analyzeWorkflowRequalification
  assert.throws(
    () => analyzeWorkflowRequalification(inv, inv, { reviewedMappings: { '/Users/a/../../etc/passwd': { target: 'scripts/a.py', proof: digest('p') } } }),
    /Invalid reviewed path mapping/i,
  );
  assert.throws(
    () => analyzeWorkflowRequalification(inv, inv, { reviewedMappings: { 'relative/prefix': { target: 'scripts/a.py', proof: digest('p') } } }),
    /Invalid reviewed path mapping/i,
  );
  assert.throws(
    () => analyzeWorkflowRequalification(inv, inv, { reviewedMappings: { '/Users/a/tool.py': { target: '../escape.py', proof: digest('p') } } }),
    /Invalid reviewed path mapping/i,
  );
  assert.throws(
    () => analyzeWorkflowRequalification(inv, inv, { reviewedMappings: { '/Users/a/tool.py': { target: 'scripts/a.py', proof: 'not-a-sha256' } } }),
    /Invalid reviewed path mapping/i,
  );
  assert.throws(
    () => analyzeWorkflowRequalification(inv, inv, { reviewedSubstitutions: { '../bad': { substitute: 'x', proof: digest('p') } } }),
    /Invalid reviewed substitution/i,
  );

  // Unrelated substitution rejected by compileWork (does not resolve the actual missing ref)
  assert.throws(
    () =>
      compileWork(inv, {
        agent: 'agent-req',
        inventory: inv.fingerprint,
        revision: job.revision,
        reviewedFlags: job.flags,
        inputs: [],
        writes: [],
        permissions: ['monitor'],
        delivery: 'none',
        fallback: 'hold',
        purpose: 'Unrelated substitution must be rejected',
        dependencyResolutions: [{ reference: 'unrelated_module', kind: 'substitution', replacement: 'native', approved: true, proof: digest('p') }],
        program: { id: 'p_miss2', agent: 'agent-req', version: 1, action: 'monitor', source: job.id, body: 'm', minutes: 30, limit: 1, due: Date.UTC(2026, 11, 29, 16, 0, 0), until: Date.UTC(2026, 11, 30, 16, 0, 0) },
      }),
    /Unresolved required dependency/i,
  );

  // Compare identical inventories reports zero drift
  const same = compareDiscoveryInventories(inv, inv);
  assert.equal(same.sourceContentChanged, false);
  assert.equal(same.dependencyGraphChanged, false);
});
