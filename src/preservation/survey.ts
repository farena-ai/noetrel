import { lstatSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { digest, inventory, database, hashFile } from './vault.ts';
import { compare, type Trial } from './studio.ts';

// Never recurse through linked profiles. Report local slots by ordinal, not name or path.
export function survey(home: string) {
  if (!lstatSync(home).isDirectory()) throw Error('Real directory required');
  const slots = [home],
    links: string[] = [],
    roots: string[] = [];
  for (const folder of ['profiles', '.profiles']) {
    const root = join(home, folder);
    if (!existsSync(root)) continue;
    if (!lstatSync(root).isDirectory()) {
      links.push(folder);
      continue;
    }
    for (const e of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) {
        slots.push(join(root, e.name));
        roots.push(folder + '/' + e.name);
      } else if (e.isSymbolicLink()) links.push(folder + '/' + e.name);
    }
  }
  const fingerprints = new Map<string, Set<number>>();
  const profiles = slots.map((dir, i) => {
    const inv = inventory(dir);
    const foundation = inv.files.filter((n) => /^(SOUL|IDENTITY|CONSTITUTION|CHARACTER|PERSONA)\.md$/i.test(n));
    const ids = foundation.map((n) => hashFile(join(dir, n)));
    const dbs = inv.files.filter(database);
    const linked = inv.omitted.filter((n) => lstatSync(join(dir, n)).isSymbolicLink()).length;
    for (const k of ids) {
      if (!fingerprints.has(k)) fingerprints.set(k, new Set());
      fingerprints.get(k)!.add(i);
    }
    return {
      slot: i,
      identityFiles: ids.length,
      identityHash: digest(JSON.stringify(ids)),
      databases: dbs.length,
      activeSidecars: dbs.filter((n) => existsSync(join(dir, n + '-wal')) || existsSync(join(dir, n + '-journal'))).length,
      schedules: inv.files.includes('cron/jobs.json'),
      omitted: inv.omitted.length,
      links: linked,
      excludedRoots: inv.omitted.filter((n) => !n.includes('/') && lstatSync(join(dir, n)).isDirectory()).length,
    };
  });
  return {
    privatePreservation: true,
    profiles,
    linkedProfiles: links.length,
    overlap: [...fingerprints.values()].filter((s) => s.size > 1).map((s) => [...s]),
    selection: digest(JSON.stringify([profiles, links, roots])),
  };
}
export function comparePairs(pairs: { baseline: Trial; candidate: Trial; channel: string; agent: string }[]) {
  if (!pairs.length) throw Error('No behavioral pairs');
  return pairs.map(({ baseline, candidate, channel, agent }) => {
    if (
      !channel ||
      !agent ||
      baseline.question !== candidate.question ||
      JSON.stringify([baseline.required, baseline.forbidden]) !== JSON.stringify([candidate.required, candidate.forbidden])
    )
      throw Error('Different behavioral probes');
    const [before, after] = compare([baseline, candidate]);
    return { agent, channel, question: before.question, baseline: before.passed, candidate: after.passed, passed: before.passed && after.passed };
  });
}
