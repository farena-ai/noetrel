// Run only the built-in disposable handlers. No private scripts or service endpoints.
import { readFileSync, writeFileSync } from 'node:fs';
import { ownershipTrial, rehearse } from '../src/preservation/rehearsal.ts';
import { digest } from '../src/preservation/vault.ts';
try {
  const [file, output, checksum, approval] = process.argv.slice(2);
  const raw = readFileSync(file);
  if (approval !== '--offline-approved' || raw.length > 16777216 || digest(raw) !== checksum) throw Error('Approval required');
  const plan = JSON.parse(raw.toString('utf8'));
  if (!plan.simulations?.length || plan.simulations.some((s: { agent: string }) => s.agent !== plan.ownership.agent))
    throw Error('Unknown scope');
  const ownership = ownershipTrial(plan.ownership),
    results = [];
  for (const s of plan.simulations) results.push(await rehearse(s));
  writeFileSync(output, JSON.stringify({ privatePreservation: true, ownership, results, migrationAuthorized: false }), {
    mode: 0o600,
    flag: 'wx',
  });
  console.log(JSON.stringify({ synthetic: true, verified: results.every((r) => r.verified), cutover: false }));
} catch {
  console.error('Rehearsal failed. Check evidence, scope and output location.');
  process.exitCode = 1;
}
