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

import { sealQueue, openQueue } from '../src/preservation/records.ts';
import { reconcileQueues, decide, readSnapshot, resolveIdentity } from '../src/preservation/recovery.ts';
import { withdraw, withdrawn, deadlines } from '../src/preservation/reasoning.ts';
import { digest, readonlyDB } from '../src/preservation/vault.ts';
import { assess, simulate, clinicalCheck, matrix, activity, replay, compileWork } from '../src/preservation/qualification.ts';
import {
  putField,
  readField,
  controlVault,
  enroll,
  rollbackProgram,
  reviewState,
  workLog,
  changeProgram,
} from '../src/preservation/programs.ts';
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
    case 'queue': {
      const q = readSnapshot(a, json(b));
      writeFileSync(c, sealQueue(q.agent, secret(), q), { flag: 'wx', mode: 0o600 });
      emit({ counts: q.counts, fingerprint: q.fingerprint, manifest: q.manifest, inputs: q.inputs });
      break;
    }
    case 'claims': {
      const key = secret(),
        q = openQueue(a, key, readFileSync(b));
      const rows = (await import('../src/preservation/source-claims.ts')).sourceClaims(q);
      writeFileSync(c, sealQueue(a, key, { agent: a, source: q.fingerprint, rows }), { mode: 0o600, flag: 'wx' });
      emit({ count: rows.length });
      break;
    }
    case 'inventory': {
      const key = secret(),
        q = openQueue(a, key, readFileSync(b));
      const { inventory, auditRows } = await import('../src/preservation/inventory.ts');
      if (c) writeFileSync(c, sealQueue(a, key, { agent: a, fingerprint: q.fingerprint, rows: auditRows(q) }), { flag: 'wx', mode: 0o600 });
      emit(inventory(q));
      break;
    }
    case 'identity-screen': {
      const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(approvedBytes(a, b, c));
      emit((await import('../src/preservation/identity79.ts')).screenIdentity(source));
      break;
    }
    case 'rehearse-agent': {
      const plan = JSON.parse(approvedBytes(b, c, d).toString('utf8'));
      if (plan.agent !== a) throw Error('Wrong agent');
      const result = await (await import('../src/preservation/rehearse710.ts')).qualify(plan);
      emit(result);
      if (!result.passed) process.exitCode = 1;
      break;
    }
    case 'inspect-identity': {
      const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(approvedBytes(a, b, c));
      emit((await import('../src/preservation/identity710.ts')).inspect(text));
      break;
    }
    case 'audit-speakers': {
      const key = secret(),
        q = openQueue(a, key, readFileSync(b)),
        plan = JSON.parse(approvedBytes(c, flag, process.argv[8]).toString('utf8'));
      if (
        plan.agent !== a ||
        q.agent !== a ||
        q.profileKey !== plan.profile ||
        plan.fingerprint !== q.fingerprint ||
        !Array.isArray(plan.rows) ||
        !Array.isArray(plan.links)
      )
        throw Error('Foreign speaker review');
      const { auditSpeaker } = await import('../src/preservation/archive710.ts');
      const seen = new Set(),
        counts: Record<string, number> = {};
      const rows = plan.rows.map((r: { ref: string; events: Parameters<typeof auditSpeaker>[2] }) => {
        if (seen.has(r.ref) || !Array.isArray(r.events)) throw Error('Duplicate evidence');
        seen.add(r.ref);
        const result = auditSpeaker(q, r.ref, r.events, plan.links);
        counts[result.status] = (counts[result.status] ?? 0) + 1;
        return { ref: r.ref, ...result };
      });
      writeFileSync(d, sealQueue(a, key, { agent: a, profile: q.profileKey, fingerprint: q.fingerprint, rows }), {
        flag: 'wx',
        mode: 0o600,
      });
      emit(counts);
      break;
    }
    case 'compare-behavior': {
      const plan = JSON.parse(approvedBytes(b, c, d).toString('utf8'));
      if (plan.agent !== a) throw Error('Wrong agent');
      const result = (await import('../src/preservation/behavior79.ts')).compareBehavior(a, plan.profile, plan.items);
      emit(result);
      if (!result.passed) process.exitCode = 1;
      break;
    }
    case 'reconstruct':
    case 'reports': {
      const key = secret(),
        q = openQueue(a, key, readFileSync(b)),
        plan = JSON.parse(approvedBytes(c, flag, process.argv[8]).toString('utf8'));
      if (q.agent !== a || plan.agent !== a || q.profileKey !== plan.profile || plan.fingerprint !== q.fingerprint)
        throw Error('Stale plan');
      const api = await import('../src/preservation/history79.ts');
      if (command === 'reconstruct') {
        const { queue, choices } = api.reconstruct(q, plan);
        writeFileSync(d, sealQueue(a, key, queue), { flag: 'wx', mode: 0o600 });
        emit({ reconstructed: choices.length, fingerprint: queue.fingerprint });
      } else {
        const decisions = plan.journal
          ? (await import('../src/preservation/review-center.ts')).resumeReview(
              q,
              key,
              approvedBytes(plan.journal, plan.journalHash, process.argv[8]),
            )
          : [];
        const seen = new Set(decisions.map((x) => x.ref));
        if (!Array.isArray(plan.rows) || !plan.rows.length || plan.rows.length > q.items.length) throw Error('Invalid selection');
        const at = Date.now();
        for (const row of plan.rows) {
          if (seen.has(row.ref)) throw Error('Previously reviewed');
          seen.add(row.ref);
          decisions.push(api.reportDecision(q, row.ref, at, row.scale));
        }
        decide(q, decisions);
        writeFileSync(d, sealQueue(a, key, { agent: a, fingerprint: q.fingerprint, decisions }), { flag: 'wx', mode: 0o600 });
        emit({ added: plan.rows.length });
      }
      break;
    }
    case 'outcomes': {
      const key = secret(),
        q = openQueue(a, key, readFileSync(b)),
        plan = JSON.parse(approvedBytes(c, flag, process.argv[8]).toString('utf8'));
      const log = (await import('../src/preservation/review-center.ts')).resumeReview(
        q,
        key,
        approvedBytes(plan.journal, plan.journalHash, process.argv[8]),
      );
      const rows = (await import('../src/preservation/certification.ts')).outcomesFor(q, log, plan.reviewer);
      const totals = (await import('../src/preservation/certification.ts')).reconcileDecisions(q, rows);
      if (plan.transfer) {
        const receipt = json(plan.transfer).transfer;
        const report = (await import('../src/preservation/materialize.ts')).verifyTransfer(
          q,
          log,
          receipt,
          readFileSync(plan.candidateKey, 'utf8'),
          plan.candidate,
          plan.reviewer,
        );
        totals.critical = report.openCritical;
      }
      write(d, { facts: totals, outcomes: rows, reviewer: plan.reviewer, journalDigest: digest(JSON.stringify(log)) });
      break;
    }
    case 'review-center': {
      if (!process.stdout.isTTY) throw Error('Use an interactive terminal');
      const { reviewCenter } = await import('../src/preservation/review-center.ts');
      const { address, credential } = await reviewCenter(a, secret(), readFileSync(b), c);
      console.log('Local review for 30 minutes', address, 'Operator code', credential);
      break;
    }
    case 'reconcile-queues': {
      const key = secret(),
        report = reconcileQueues(openQueue(a, key, readFileSync(b)), openQueue(a, key, readFileSync(c)));
      writeFileSync(d, sealQueue(a, key, report), { flag: 'wx', mode: 0o600 });
      emit({ count: report.changes.length });
      break;
    }
    case 'review': {
      const q = openQueue(a, secret(), readFileSync(b));
      const offset = Number(c ?? 0);
      if (q.agent !== a || !Number.isSafeInteger(offset) || offset < 0) throw Error();
      emit({
        agent: q.agent,
        fingerprint: q.fingerprint,
        counts: q.counts,
        directory: q.directory,
        items: q.items.slice(offset, offset + 20),
      });
      break;
    }
    case 'impact': {
      const q = openQueue(a, secret(), readFileSync(b));
      const impact = resolveIdentity(q, c, d);
      emit({ ...impact, ownershipReview: digest(JSON.stringify(impact)) });
      break;
    }
    case 'resolve': {
      const plan = JSON.parse(approvedBytes(b, d, flag).toString('utf8'));
      const q = readSnapshot(a, plan.snapshot);
      if (q.fingerprint !== plan.fingerprint) throw Error('Changed source');
      const key = secret();
      if (plan.journal && plan.decisions) throw Error('Ambiguous review');
      const decisions = plan.journal
        ? (await import('../src/preservation/review-center.ts')).resumeReview(q, key, approvedBytes(plan.journal, plan.journalHash, flag))
        : plan.decisions;
      const decision = decide(q, decisions);
      writeProtected(c, q.agent, key, decision.records);
      emit({ counts: q.counts, accepted: decision.records.length, pending: decision.pending, decisions: decision.decisions });
      break;
    }
    case 'clinical-check':
    case 'restore-selection': {
      const plan = JSON.parse(approvedBytes(b, d, flag).toString('utf8')),
        key = secret();
      if (plan.agent !== a) throw Error('Wrong agent');
      const rows = openRecords(a, key, approvedBytes(plan.bundle, plan.bundleHash, flag));
      if (command === 'clinical-check') {
        const actual = openRecords(a, key, approvedBytes(plan.actual, plan.actualHash, flag));
        write(c, clinicalCheck(rows, actual, plan.links));
        break;
      }
      const until = deadlines(rows);
      const selection = rows.filter((r) => plan.ids.includes(r.id) && (until.get(r.id) ?? 0) > Date.now());
      if (
        !selection.length ||
        selection.length !== plan.ids.length ||
        selection.some(
          (r) => r.supersedes || r.evidence?.some((x) => rows.some((y) => y.id === x || y.recordKey === x) && !plan.ids.includes(x)),
        )
      )
        throw Error('Incomplete selection');
      writeProtected(c, a, key, selection);
      break;
    }
    case 'interval-trace': {
      const { traceIntervals } = await import('../src/preservation/interval-audit.ts');
      write(b, traceIntervals(json(a)));
      break;
    }
    case 'interval-audit': {
      const { auditIntervals } = await import('../src/preservation/interval-audit.ts');
      write(b, auditIntervals(json(a)));
      break;
    }
    case 'occurrences': {
      const spec = json(a);
      const { expectedRuns, checkRuns } = await import('../src/preservation/occurrences.ts');
      const expected = expectedRuns(spec.programs, spec.start, spec.end, spec.events, spec.completions);
      write(b, { expected, ...(spec.actual ? { comparison: checkRuns(expected, spec.actual, spec.tolerance ?? 0) } : {}) });
      break;
    }
    case 'forecast':
    case 'replay': {
      const x = json(a);
      write(b, {
        report:
          command === 'forecast' ? simulate(x.programs, x.start, x.days) : await replay(x.programs, x.start, x.days, x.events, x.scenario),
      });
      break;
    }
    case 'coverage': {
      const inv = json(a);
      const db = d ? readonlyDB(d) : null;
      try {
        write(b, { items: matrix(inv, c && c !== '-' ? json(c) : [], db ? activity(db) : {}) });
      } finally {
        db?.close();
      }
      break;
    }
    case 'compile-work':
      write(c, { agent: json(b).agent, operation: 'enroll', program: compileWork(json(a), json(b)) });
      break;
    case 'request-host': {
      const request = JSON.parse(approvedBytes(a, c, d).toString('utf8'));
      write(b, { message: (await import('../src/preservation/host-adapter.ts')).signRequest(request, secret()) });
      break;
    }
    case 'verify-host': {
      const spec = json(a);
      const output = (await import('../src/preservation/host-adapter.ts')).verifyHost(spec.request, spec.result, spec.publicKey);
      emit({ output });
      break;
    }
    case 'handoff-trial':
      emit((await import('../src/preservation/certification.ts')).handoff(json(a)));
      break;
    case 'attest-day': {
      const record = JSON.parse(approvedBytes(a, c, d).toString('utf8'));
      const receipt = (await import('../src/preservation/certification.ts')).attest(record, secret());
      write(b, { ...receipt, previous: digest(JSON.stringify([receipt.record, receipt.signature])) });
      break;
    }
    case 'attest-capability': {
      const report = JSON.parse(approvedBytes(a, d, flag).toString('utf8'));
      write(c, (await import('../src/preservation/certification.ts')).attestCapability(report, b, secret()));
      break;
    }
    case 'attest-review': {
      const packet = JSON.parse(approvedBytes(a, c, d).toString('utf8'));
      write(b, { approval: (await import('../src/preservation/certification.ts')).signReview(packet, secret()) });
      break;
    }
    case 'certify': {
      const packet = json(a);
      const key = secret(),
        queue = openQueue(packet.review.agent, key, readFileSync(b));
      if (packet.journalFile)
        packet.journal = (await import('../src/preservation/review-center.ts')).resumeReview(queue, key, readFileSync(packet.journalFile));
      emit(
        await (
          await import('../src/preservation/certification.ts')
        ).certify(packet, queue, readFileSync(c, 'utf8'), readFileSync(d, 'utf8')),
      );
      break;
    }
    case 'qualify':
      emit({ ...assess(json(a)), scope: 'preliminary', migrationAuthorized: false });
      break;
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
    case 'agent-status':
    case 'restore-health':
    case 'continuity':
    case 'program':
    case 'reconcile':
    case 'cancel':
    case 'mount':
    case 'schedule':
    case 'receipts': {
      checkAgentRoot(a);
      const id = b === 'main' ? 'main' : json(join(a, 'companion.json')).id;
      if (id !== b || (id === 'main' && existsSync(join(a, 'companion.json'))) || !existsSync(join(a, 'sara.db')))
        throw Error('Wrong agent');
      const db = new DatabaseSync(join(a, 'sara.db'), { readOnly: command === 'receipts' || command === 'agent-status' });
      try {
        if (command === 'agent-status') {
          const settings = join(a, 'settings.json');
          emit(
            (await import('../src/preservation/status710.ts')).status(
              { agent: id, db, dir: a },
              json(join(a, 'persona.json')),
              existsSync(settings) ? json(settings) : {},
            ),
          );
          break;
        }
        if (command === 'program') {
          const op = JSON.parse(approvedBytes(c, d, flag).toString('utf8'));
          if (op.agent !== id) throw Error('Wrong agent');
          const h = { db, agent: id, dir: a };
          switch (op.operation) {
            case 'review-day':
            case 'review-change':
            case 'review-traffic': {
              if (op.rules.agent !== id) throw Error('Wrong review owner');
              const { pin } = await import('../src/preservation/review710.ts');
              const vault = pin(h, op.rules.profile);
              const work = await import('../src/preservation/workflow-review.ts');
              const now = Date.now();
              const result = op.operation === 'review-day' ? work.laneReview(op.rules, op.snapshot, now)
                : op.operation === 'review-change' ? work.changeReview(op.rules, op.proposal, op.evidence, now)
                : work.trafficReview(op.rules, op.snapshot);
              const context = JSON.stringify(['offline-review-v1', id, op.rules.profile, op.operation, d]);
              const payload = JSON.stringify(result);
              const sealed = vault.seal(payload, context);
              if (vault.unseal(sealed, context) !== payload) throw Error('Review encryption failed');
              write(op.output, { sealed, operation: op.operation, input: d, reviewOnly: true });
              emit({ status: 'status' in result ? result.status : 'review', reviewOnly: true });
              break;
            }
            case 'event-cache': {
              if (op.rules.agent !== id) throw Error('Wrong cache owner');
              const { eventCache } = await import('../src/preservation/collection.ts');
              const entries = eventCache(op.rules, op.snapshot, Date.now());
              writeFileSync(op.output, JSON.stringify(entries), { flag: 'wx', mode: 0o600 });
              emit({ count: entries.length });
              break;
            }
            case 'reserve-feed':
            case 'finish-feed': {
              const now = Date.now();
              const active = reviewState(h).find((row) => row.id === op.program.id && row.version === op.program.version);
              if (!active || !['suspended', 'ready'].includes(active.state)) throw Error('No pending occurrence');
              const { feed } = (await import('../src/preservation/portable710.ts')).lease(h, op.program, Math.max(now, active.due), active.due);
              if (!feed?.policy.sources?.includes(op.source) || withdrawn(controlVault(h), id, [op.source]))
                throw Error('Unavailable feed source');
              const source = { agent: id, account: feed.account, profile: feed.profile, source: op.source };
              const pacing = await import('../src/preservation/feed-pacing.ts');
              emit(op.operation === 'reserve-feed'
                ? pacing.reserveFeed(h, source, op.spacingMs, now)
                : pacing.finishFeed(h, source, op.ticket, op.result, now));
              break;
            }
            case 'review-alerts':
            case 'prepare-signals':
            case 'prepare-papers':
            case 'prepare-pages':
            case 'prepare-alerts':
            case 'prepare-extracts':
            case 'prepare-alternatives':
            case 'prepare-headlines': {
              const now = Date.now();
              const active = reviewState(h).find((row) => row.id === op.program.id && row.version === op.program.version);
              if (!active || !['suspended', 'ready'].includes(active.state)) throw Error('No pending occurrence');
              const { due } = active;
              const { feed } = (await import('../src/preservation/portable710.ts')).lease(h, op.program, Math.max(now, due), due);
              const extracts = op.operation === 'prepare-extracts';
              const alerts = op.operation === 'prepare-alerts' || op.operation === 'review-alerts';
              const rules = extracts ? op.plan : op.rules;
              if (
                !feed?.policy.sources ||
                Boolean(feed.policy.signal) !== (op.operation === 'prepare-signals') ||
                Boolean(feed.policy.alternative) !== (op.operation === 'prepare-alternatives') ||
                Boolean(feed.policy.papers) !== (op.operation === 'prepare-papers') ||
                Boolean(feed.policy.pages) !== (op.operation === 'prepare-pages') ||
                Boolean(feed.policy.alerts) !== alerts ||
                Boolean(feed.policy.extracts) !== extracts ||
                (extracts && !feed.policy.documents) ||
                rules.agent !== id ||
                rules.profile !== feed.profile ||
                rules.account !== feed.account ||
                rules.scope !== feed.policy.scope ||
                feed.policy.rules.length !== 1 ||
                feed.policy.rules[0].metric !== 'eligible'
              )
                throw Error('Unbound collection');
              const collection = await import('../src/preservation/collection.ts');
              if (op.operation === 'review-alerts') {
                const pending = collection.provisionalAlerts(rules, feed.policy.sources, op.snapshots, now);
                writeFileSync(op.output, JSON.stringify(pending), { flag: 'wx', mode: 0o600 });
                emit({ count: pending.length, reviewOnly: true });
                break;
              }
              let output;
              if (extracts) {
                const key = approvedBytes(op.publicKey, op.keyHash, flag).toString('utf8');
                const { registerExtracts } = await import('../src/preservation/portable710.ts');
                const registered = await registerExtracts(h, op.program, op.plan, key, op.signature, now, op.documents);
                const evidence = op.plan.claims.map((claim: { source: string }) =>
                  op.plan.evidence.find((row: { source: string }) => row.source === claim.source));
                output = collection.reviewedItems(feed.policy.sources, evidence, registered.ids);
              } else if (feed.policy.signal) {
                const { prepareSignals } = await import('../src/preservation/workflow-signals.ts');
                output = prepareSignals(rules, feed.policy.signal, feed.policy.sources, op.snapshots, now);
              } else if (feed.policy.alternative) {
                output = collection.prepareAlternatives(rules, feed.policy.alternative, feed.policy.sources, op.snapshots, now);
              } else if (feed.policy.papers) {
                output = collection.preparePapers(rules, feed.policy.sources, op.snapshots, now);
              } else if (feed.policy.pages) {
                output = collection.preparePages(rules, feed.policy.pages, op.snapshots, now);
              } else if (alerts) {
                output = collection.prepareAlerts(rules, feed.policy.sources, op.snapshots, now);
              } else {
                output = collection.prepareHeadlines(rules, feed.policy.sources, op.snapshots, now, feed.policy.independent);
              }
              const batch = {
                agent: id,
                receipt: op.program.portable,
                account: feed.account,
                revision: feed.revision,
                scope: feed.policy.scope,
                due,
                captured: now,
                ...output,
              };
              writeFileSync(op.output, JSON.stringify(batch), { flag: 'wx', mode: 0o600 });
              emit({ count: output.items.length, complete: !output.coverage, ...(feed.retired ? { retired: feed.retired } : {}) });
              break;
            }
            case 'route-history': {
              emit((await import('../src/preservation/history-routes.ts')).routeHistory(h, op.plan));
              break;
            }
            case 'screen-history': {
              const rows = (await import('../src/preservation/archive710.ts')).screenHistory(h, op.profile, op.routes, op.archive);
              writeFileSync(
                op.output,
                sealQueue(id, secret(), { agent: id, profile: op.profile, routes: op.routes, archive: op.archive, rows }),
                { flag: 'wx', mode: 0o600 },
              );
              emit({ count: rows.length });
              break;
            }
            case 'approve-history-batch': {
              const key = approvedBytes(op.publicKey, op.keyHash, flag).toString('utf8');
              emit((await import('../src/preservation/archive710.ts')).authorizeHistory(h, op.entries, key));
              break;
            }
            case 'read-routes': {
              const rows = (await import('../src/preservation/history-routes.ts')).readRoutes(h, op.profile, op.revision);
              writeFileSync(op.output, sealQueue(id, secret(), { agent: id, profile: op.profile, revision: op.revision, rows }), {
                flag: 'wx',
                mode: 0o600,
              });
              emit({ count: rows.length });
              break;
            }
            case 'register-extracts': {
              const key = approvedBytes(op.publicKey, op.keyHash, flag).toString('utf8');
              emit(await (await import('../src/preservation/portable710.ts')).registerExtracts(h, op.program, op.plan, key, op.signature, Date.now(), op.documents));
              break;
            }
            case 'verify-extracts': {
              const key = approvedBytes(op.publicKey, op.keyHash, flag).toString('utf8');
              emit(await (await import('../src/preservation/review-feed.ts')).inspectExtracts(h, op.plan, key, op.signature));
              break;
            }
            case 'read-workflow': {
              const { readWorkflow } = await import('../src/preservation/workflow-timer.ts');
              const report = readWorkflow(h, op.program, op.due);
              writeFileSync(op.output, sealQueue(id, secret(), report), { flag: 'wx', mode: 0o600 });
              emit({ status: report.result.status, reviewOnly: true });
              break;
            }
            case 'submit-workflow':
            case 'decide-workflow': {
              const key = approvedBytes(op.publicKey, op.keyHash, flag).toString('utf8');
              const timer = await import('../src/preservation/workflow-timer.ts');
              emit(op.operation === 'submit-workflow'
                ? timer.submitWorkflow(h, op.program, op.batch, key, op.signature)
                : timer.decideWorkflow(h, op.program, op.due, op.decision, key, op.signature));
              break;
            }
            case 'submit-feed': {
              const key = approvedBytes(op.publicKey, op.keyHash, flag).toString('utf8');
              emit((await import('../src/preservation/portable710.ts')).submitFeed(h, op.program, op.batch, key, op.signature));
              break;
            }
            case 'archive-history': {
              const key = secret(),
                q = openQueue(id, key, approvedBytes(op.queue, op.queueHash, flag));
              if (q.profileKey !== op.profile || q.fingerprint !== op.fingerprint) throw Error('Changed input');
              emit((await import('../src/preservation/archive710.ts')).archive(h, q, op.previous));
              break;
            }
            case 'search-history': {
              const rows = (await import('../src/preservation/archive710.ts')).search(h, op.profile, op.cue);
              writeFileSync(op.output, sealQueue(id, secret(), { agent: id, profile: op.profile, rows }), { flag: 'wx', mode: 0o600 });
              emit({ count: rows.length });
              break;
            }
            case 'approve-private-history':
            case 'approve-project-history':
            case 'review-identity':
            case 'provision-portable': {
              const reviewer = approvedBytes(op.publicKey, op.keyHash, flag).toString('utf8');
              if (op.plan.agent !== id) throw Error('Wrong reviewer scope');
              if (op.operation === 'approve-project-history' || op.operation === 'approve-private-history') {
                if (op.operation !== 'approve-' + op.plan.action) throw Error('Wrong history purpose');
                emit((await import('../src/preservation/archive710.ts')).authorize(h, op.plan, reviewer, op.signature));
              } else if (op.operation === 'review-identity') {
                const read = (file: string, rev: string) =>
                  new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(approvedBytes(file, rev, flag));
                emit(
                  (await import('../src/preservation/identity710.ts')).accept(
                    h,
                    read(op.original, op.plan.original),
                    read(op.file, op.plan.revision),
                    op.plan,
                    reviewer,
                    op.signature,
                  ),
                );
              } else {
                const service = await import('../src/preservation/portable710.ts');
                const registry = JSON.parse(approvedBytes(op.registry, op.registryHash, flag).toString('utf8'));
                const receipt = (await import('../src/preservation/review710.ts')).atomic(h, () => {
                  const program = service.provision(h, op.plan, registry, reviewer, op.signature);
                  enroll(h, program);
                  return program.portable;
                });
                emit({ receipt });
              }
              break;
            }
            case 'install-identity': {
              if (op.sections?.length) throw Error('Independent review required');
              const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(approvedBytes(op.file, op.revision, flag));
              emit((await import('../src/preservation/identity79.ts')).saveIdentity(h, source, op));
              break;
            }
            case 'restore-identity': {
              const source = (await import('../src/preservation/identity79.ts')).restoreIdentity(h, op.profile);
              if (digest(source) !== op.revision) throw Error('Stale identity');
              writeFileSync(op.output, source, { flag: 'wx', mode: 0o600 });
              emit({ revision: op.revision });
              break;
            }
            case 'native-adapter': {
              const registry = JSON.parse(approvedBytes(op.registry, op.registryHash, flag).toString('utf8'));
              if (op.request.root !== digest((await import('node:fs')).realpathSync(h.dir))) throw Error('Wrong service root');
              emit(await (await import('../src/preservation/adapters79.ts')).runAdapter(h, op.request, registry));
              break;
            }
            case 'execute-host': {
              const msg = json(op.requestFile).message;
              write(op.output, { result: (await import('../src/preservation/host-adapter.ts')).executeHost(h, op.grant, msg, secret()) });
              break;
            }
            case 'pipeline':
              emit((await import('../src/preservation/effect-contract.ts')).inspectEffects(h, op.source));
              break;
            case 'materialize': {
              const keys = JSON.parse(secret());
              if (!op.replaceReviewedIndexes || op.replaceReviewedIndexes !== true || existsSync(op.output))
                throw Error('Require fresh destination');
              const q = openQueue(id, keys.queue, approvedBytes(op.queue, op.queueHash, flag));
              const log = (await import('../src/preservation/review-center.ts')).resumeReview(
                q,
                keys.queue,
                approvedBytes(op.journal, op.journalHash, flag),
              );
              const m = await import('../src/preservation/materialize.ts');
              const transfer = m.materializeReviewed(h, q, log, op.plan, keys.signingKey);
              write(op.output, { transfer });
              emit(transfer.report);
              break;
            }
            case 'verify-destination': {
              const key = secret(),
                q = openQueue(id, key, approvedBytes(op.queue, op.queueHash, flag));
              const log = (await import('../src/preservation/review-center.ts')).resumeReview(
                q,
                key,
                approvedBytes(op.journal, op.journalHash, flag),
              );
              const receipts = (await import('../src/preservation/materialize.ts')).checkDestination(h, q, log, op.plan);
              emit({ count: receipts.length, checks: digest(JSON.stringify(receipts)) });
              break;
            }
            case 'timer-cadence': {
              const timers = await import('../src/preservation/programs.ts');
              const second = Object.hasOwn(op, 'second') ? timers.setTimerCadence(h, op.second) : timers.timerCadence(h);
              emit({ agent: id, second });
              break;
            }
            case 'pin-portable':
              (await import('../src/preservation/programs.ts')).controlVault(h, true);
              (await import('../src/preservation/automation.ts')).pinPortable(db, id, op.pin);
              emit({ paired: true });
              break;
            case 'restore-trial':
              emit(await (await import('../src/preservation/programs.ts')).restoreTrial(h, secret(), op.attachments));
              break;
            case 'ingest':
              emit((await import('../src/preservation/programs.ts')).ingest(h, op.batch));
              break;
            case 'projection': {
              const rows = (await import('../src/preservation/programs.ts')).projection(h, op.scope);
              writeFileSync(op.output, sealQueue(id, secret(), { agent: id, rows }), { flag: 'wx', mode: 0o600 });
              emit({ count: rows.length });
              break;
            }
            case 'repair-index':
              emit((await import('../src/preservation/programs.ts')).repairEvidence(h));
              break;
            case 'deliveries':
              emit((await import('../src/preservation/programs.ts')).deliveryHistory(h, op.id));
              break;
            case 'save-floor': {
              const data = (await import('../src/preservation/programs.ts')).floor(h);
              const blob = sealQueue(id, secret(), data);
              writeFileSync(op.output, blob, { flag: 'wx', mode: 0o600 });
              emit({ receipt: digest(blob), count: data.entries.length });
              break;
            }
            case 'restore-floor': {
              const bytes = approvedBytes(op.file, op.receipt, flag);
              emit((await import('../src/preservation/programs.ts')).mergeFloor(h, openQueue(id, secret(), bytes)));
              break;
            }
            case 'effects':
              emit((await import('../src/preservation/programs.ts')).effects(h, op.id));
              break;
            case 'field':
              putField(h, op.field);
              break;
            case 'read-field':
              emit(readField(h, op.id));
              break;
            case 'enroll':
              enroll(h, op.program);
              break;
            case 'rollback':
              rollbackProgram(h, op.id, op.version, op.due, op.until);
              break;
            case 'log':
              emit(workLog(h, op.id));
              break;
            case 'state':
              break;
            case 'withdraw':
              withdraw(controlVault(h), id, op.ref);
              break;
            case 'availability': {
              const req = op.request;
              if (req.companion !== id || req.capability !== 'availability') throw Error();
              const packet = verifyResponse(req, json(op.response), secret()),
                v = controlVault(h);
              const k = 'used-' + packet.nonce;
              if (v.has(k)) throw Error('Repeated receipt');
              v.set(k, 'consumed');
              v.set('host-availability', JSON.stringify({ agent: id, at: Date.now(), hash: packet.hash }));
              break;
            }
            default:
              changeProgram(h, op.id, op.operation, Date.now(), op.occurrence);
          }
          if (op.operation !== 'reserve-feed' && op.operation !== 'finish-feed') emit(reviewState(h));
          break;
        }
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
