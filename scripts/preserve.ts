// Local operator entry point. No server, bot, model, plugin or scheduler is started.
import { existsSync, openSync, closeSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectHome, rehearse, deploy, rollback, verifyPair, compare, type Plan } from '../src/preservation/studio.ts';
import { seal, restore } from '../src/preservation/vault.ts';
import { translate, writeProtected, baseline } from '../src/preservation/operator.ts';
import { openRecords, searchRecords } from '../src/preservation/records.ts';
import { DatabaseSync } from 'node:sqlite';
import { mountRecords } from '../src/preservation/recall.ts';
import { schedule, receipts, convertLegacy, cancelJob, reconcileJob, compileRecipe } from '../src/preservation/automation.ts';
import { checkAgentRoot } from '../src/agent-boundary.ts';
import { comparePairs, survey } from '../src/preservation/survey.ts';
import { clinicalRecords, disclosure } from '../src/preservation/clinical.ts';
import { HealthLog } from '../src/health-log.ts';
import { installContinuity } from '../src/preservation/continuity.ts';
import { createHash } from 'node:crypto';
function approvedBytes(file: string, digest: string, flag: string) {
  if (flag !== '--offline-approved') throw Error('Approval missing');
  const data = readFileSync(file);
  if (createHash('sha256').update(data).digest('hex') !== digest) throw Error('Approval stale');
  return data;
}
import { relay, verifyResponse } from '../src/preservation/relay.ts';

const [command, a, b, c, d, flag] = process.argv.slice(2);
const secret = () => readFileSync(0, 'utf8').trimEnd();
const json = (f: string) => JSON.parse(readFileSync(f, 'utf8'));
const emit = (x: unknown) => console.log(JSON.stringify(x, null, 2));
const write = (path: string, obj: object) =>
  writeFileSync(path, JSON.stringify({ privatePreservation: true, ...obj }) + '\n', { flag: 'wx', mode: 0o600 });
function inspect() {
  mkdirSync(b, { mode: 0o700 });
  const fd = openSync(join(b, 'preservation-catalog.jsonl'), 'wx', 0o600);
  try {
    const r = inspectHome(a, (e) => {
      writeFileSync(
        fd,
        JSON.stringify({ privatePreservation: true, ...e, ...(e.hold ? { text: '', person: '', speaker: '', room: '' } : {}) }) + '\n',
      );
    });
    write(join(b, 'preservation-review.json'), r);
    const plan: Plan = {
      name: '',
      age: 0,
      pronouns: 'they',
      fingerprint: r.fingerprint,
      accepted: [],
      archiveReviewed: false,
      unmapped: Object.fromEntries(r.unmapped.map((table) => [table, ''])),
      operations: Object.fromEntries(r.operations.map((x) => [x.ref, ''])),
      telegram: Object.fromEntries(r.routes.map((x) => [x.ref, ''])),
      trials: [],
      recall: [],
    };
    write(join(b, 'preservation-plan.json'), { ...plan, restricted: {} });
    emit({
      files: Object.keys(r.sources).length,
      omissions: r.omitted.length,
      records: r.total,
      held: r.held,
      operations: r.operations.length,
      recipientReviews: r.routes.length,
    });
  } finally {
    closeSync(fd);
  }
}
function dashboard() {
  const r = json(join(a, 'review.json'));
  if (!r.privatePreservation) throw Error('Invalid review');
  const rows = {
    records: r.total,
    selected: r.selected,
    archiveOnly: r.archived,
    duplicates: r.duplicates,
    controls: r.dials.length,
    operationsPending: r.unresolved,
    recipientChecks: r.routes.length,
    checks: r.trials.length,
    recallPassed: r.recall.filter(Boolean).length,
    recallFailed: r.recall.filter((v: boolean) => !v).length,
    ...r.created,
  };
  console.table(rows);
  if (r.reconciliation) {
    const x = r.reconciliation;
    console.table(
      Object.entries(x.sourceCounts).map(([table, count]) => ({
        table,
        count,
        decision: x.dispositions?.[table] ?? (x.unmapped.includes(table) ? 'unresolved' : 'mapped'),
        ...x.eligibility?.[table],
      })),
    );
    console.table(x.lineage ?? {});
    console.table(x.identityFields ?? {});
  }
  console.log(r.blockers.length ? 'Blocked' : 'Ready for offline review');
  for (const reason of r.blockers) console.log(' - ' + reason);
}
try {
  process.umask(0o077);
  switch (command) {
    case 'recipe':
      write(c, compileRecipe(a, json(b), Date.now()));
      break;
    case 'convert':
      write(c, convertLegacy(a, json(b)));
      break;
    case 'survey':
      emit(survey(a));
      break;
    case 'compare-pairs': {
      const results = comparePairs(json(a).pairs);
      emit(results);
      if (results.some((x) => !x.passed)) process.exitCode = 2;
      break;
    }
    case 'clinical': {
      const plan = json(b);
      if (plan.agent !== c) throw Error('Wrong agent');
      const records = clinicalRecords(a, plan.maps);
      writeProtected(d, c, secret(), records);
      emit({ records: records.length });
      break;
    }
    case 'disclose': {
      const grant = JSON.parse(approvedBytes(b, d, flag).toString('utf8'));
      if (grant.agent !== a) throw Error('Wrong agent');
      const data = approvedBytes(grant.bundle, grant.bundleHash, flag);
      const keys = JSON.parse(secret());
      if (typeof keys.source !== 'string' || typeof keys.recipient !== 'string' || keys.source === keys.recipient)
        throw Error('Use separate secrets');
      const rows = disclosure(openRecords(a, keys.source, data), grant, c);
      writeProtected(grant.output, c, keys.recipient, rows);
      emit({ records: rows.length });
      break;
    }
    case 'restore-health':
    case 'continuity':
    case 'reconcile':
    case 'cancel':
    case 'mount':
    case 'schedule':
    case 'receipts': {
      checkAgentRoot(a);
      const id = b === 'main' ? 'main' : json(join(a, 'companion.json')).id;
      if (id !== b || (id === 'main' && existsSync(join(a, 'companion.json'))) || !existsSync(join(a, 'sara.db')))
        throw Error('Wrong agent');
      const db = new DatabaseSync(join(a, 'sara.db'), { readOnly: command === 'receipts' });
      try {
        if (command === 'reconcile') {
          const decision = JSON.parse(approvedBytes(c, d, flag).toString('utf8'));
          if (decision.agent !== id) throw Error('Wrong agent');
          reconcileJob(db, id, decision.id, decision.due, decision.outcome);
        }
        if (command === 'cancel') {
          if (d !== '--offline-approved') throw Error('Requires offline approval');
          cancelJob(db, id, c);
        }
        if (command === 'restore-health') {
          const bytes = approvedBytes(c, d, flag);
          const records = openRecords(id, secret(), bytes);
          try {
            emit(HealthLog.open(a).restoreHistory(records));
          } finally {
            HealthLog.closeFor(a);
          }
          break;
        }
        if (command === 'continuity') {
          const plan = JSON.parse(approvedBytes(c, d, flag).toString('utf8'));
          const bytes = approvedBytes(plan.bundle, plan.bundleHash, flag);
          emit(installContinuity(db, a, id, plan, openRecords(id, secret(), bytes)));
          break;
        }
        if (command === 'mount') {
          const data = approvedBytes(c, d, flag);
          mountRecords(db, a, id, openRecords(id, secret(), data));
          break;
        }
        if (command === 'schedule') {
          const job = JSON.parse(approvedBytes(c, d, flag).toString('utf8'));
          if (job.agent !== id || (job.kind === 'telegram' && json(join(a, 'settings.json')).telegram?.ownerChatId !== job.owner))
            throw Error('Unverified recipient');
          schedule(db, id, job);
        }
        emit({
          jobs: receipts(db, id),
          history: db
            .prepare('SELECT id,due,finished,status FROM portable_receipts WHERE agent=? ORDER BY finished DESC LIMIT 100')
            .all(id),
        });
      } finally {
        db.close();
      }
      break;
    }
    case 'baseline':
      if (['restore', 'repair'].includes(b) && d !== '--offline-approved') throw Error('Requires offline approval');
      emit(baseline(a, b, c));
      break;
    case 'translate':
      writeProtected(d, c, secret(), translate(a, json(b)));
      break;
    case 'protect':
      writeProtected(c, a, secret(), json(b).records);
      break;
    case 'recover':
      write(c, { records: openRecords(a, secret(), readFileSync(b)) });
      break;
    case 'lookup': {
      const q = json(c);
      write(d, { records: searchRecords(openRecords(a, secret(), readFileSync(b)), q.scope, q.context ?? '', q.cue) });
      break;
    }
    case 'seal':
      await seal(a, b, secret());
      break;
    case 'restore':
      await restore(a, b, secret());
      break;
    case 'inspect':
      inspect();
      break;
    case 'compare':
      emit(compare(json(a).trials));
      break;
    case 'rehearse': {
      const result = rehearse(a, b, json(c));
      emit({ approval: result.approval, blockers: result.blockers, created: result.created, dials: result.dials.length });
      if (result.blockers.length) process.exitCode = 2;
      break;
    }
    case 'dashboard':
      dashboard();
      break;
    case 'verify-pair':
      emit(verifyPair(a, b, c, json(d)));
      break;
    case 'install':
      if (flag !== '--offline-approved') throw Error('Requires offline approval');
      emit({ id: deploy(a, b, c, d) });
      break;
    case 'rollback':
      if (d !== '--offline-approved') throw Error('Requires offline approval');
      rollback(a, b, c);
      console.log('Retired to a recoverable folder');
      break;
    case 'verify-relay': {
      const { request } = json(a);
      const response = verifyResponse(request, json(b), secret());
      write(join(c, response.nonce + '.json'), { response });
      break;
    }
    case 'relay': {
      const { request, signature } = json(c);
      write(d, relay(a, b, request, signature, secret()));
      break;
    }
    default:
      console.log('See docs/PRESERVATION.md for seal, restore, inspect, compare, rehearse, dashboard, relay, install and rollback.');
  }
} catch (err) {
  // Parser and database errors may contain private input. Do not echo them.
  console.error(
    'Local preservation failed. Check the input, free space, review decisions and unused output paths.',
    err instanceof Error &&
      /^(Source changed|Selected record|Unknown or changed|Review the linked|Review an adult|Incomplete behavioral|Approval missing|Target unavailable|Rehearsal changed|Invalid outreach|Ambiguous person|Wrong receipt)/.test(
        err.message,
      )
      ? err.message
      : '',
  );
  process.exitCode = 1;
}
