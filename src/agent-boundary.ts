import { lstatSync } from 'node:fs';
import { join } from 'node:path';

// Operator policy cannot be turned off by a model, an imported profile or a client.
export const strictAgents = () => process.env.NOETREL_STRICT_AGENTS === '1';

export function checkAgentRoot(dir: string) {
  for (const path of [
    '',
    'accounts',
    'workspaces',
    'skills-private',
    'health-log',
    'health-log/health.key',
    'health-log/health.db',
    'journal',
    'journal/journal.db',
    'journal/journal.key',
    'my-apps',
    'my-apps/apps.db',
    'memory-lane',
    'memory-lane/lane.key',
    'memory-lane/lane.db',
    'responses-compact.key',
    'cache',
    'skills',
    'private-records',
    'private-records/master.key',
    'private-records/secrets.enc',
    'companions',
    'companion.json',
    'baseline.json',
    'persona.json',
    'settings.json',
    'sara.db',
    'sara.db-wal',
    'sara.db-shm',
    'accounts/secrets.enc',
    'accounts/master.key',
  ]) {
    if (path.endsWith('.db'))
      for (const suffix of ['-shm', '-wal', '-journal']) {
        const aux = lstatSync(join(dir, path + suffix), { throwIfNoEntry: false });
        if (aux && (!aux.isFile() || aux.nlink !== 1)) throw Error('Invalid database sidecar');
      }
    const s = lstatSync(join(dir, path), { throwIfNoEntry: false });
    if (!s) continue;
    const file = path.includes('.');
    if (file ? !s.isFile() || s.nlink !== 1 : !s.isDirectory()) throw Error('Invalid resource ownership');
  }
}
