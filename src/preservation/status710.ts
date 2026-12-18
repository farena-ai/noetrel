import { checkDials } from './studio.ts';
import { validatePersona } from '../persona.ts';
import { strictAgents } from '../agent-boundary.ts';
import type { Host } from './programs.ts';
import { TRAITS } from '../traits.ts';
export function status(h: Host, raw: unknown, settings: { memory?: { enabled?: boolean } }) {
  const p = validatePersona(raw);
  const tables = new Set(
    h.db
      .prepare("select name from sqlite_master where type='table'")
      .all()
      .map((x) => x.name),
  );
  function count(
    t:
      | 'history_archive'
      | 'history_private_grants'
      | 'native_work'
      | 'reviewed_context'
      | 'identity_archive'
      | 'portability_services',
    where = '',
  ) {
    return tables.has(t) ? Number(h.db.prepare('select count(*) n from ' + t + where).get()?.n) : 0;
  }
  const dials = checkDials(p).length;
  return {
    memory: settings.memory?.enabled !== false,
    dials,
    totalDials: TRAITS.length,
    allResponsive: dials === TRAITS.length,
    storedPositions: TRAITS.filter((t) => p.traits?.[t.id] !== undefined).length,
    strictProcess: strictAgents(),
    archived: count('history_archive'),
    reviewedPrivateHistory: count('history_private_grants'),
    reviewedProjects: count('history_archive', ' where grant_body is not null'),
    identityDocuments: count('identity_archive'),
    reviewedContext: count('reviewed_context'),
    serviceGrants: count('portability_services'),
    jobs: count('native_work'),
    ready: count('native_work', " where state='ready'"),
  };
}
