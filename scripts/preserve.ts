// Local operator entry point. No server, bot, model, plugin or scheduler is started.
import { openSync, closeSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inspectHome, rehearse, deploy, rollback, verifyPair, compare, type Plan } from '../src/preservation/studio.ts';
import { seal, restore } from '../src/preservation/vault.ts';
import { relay } from '../src/preservation/relay.ts';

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
      operations: Object.fromEntries(r.operations.map((x) => [x.ref, ''])),
      telegram: Object.fromEntries(r.routes.map((x) => [x.ref, ''])),
      trials: [],
      recall: [],
    };
    write(join(b, 'preservation-plan.json'), plan);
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
  console.log(r.blockers.length ? 'Blocked' : 'Ready for offline review');
  for (const reason of r.blockers) console.log(' - ' + reason);
}
try {
  process.umask(0o077);
  switch (command) {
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
