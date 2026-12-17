import { controlVault, readField, type Host } from './programs.ts';
import { compareEffects, type Effect } from './effect-contract.ts';
import { fingerprint as hash, valid } from './ledger78.ts';
import { withdrawn } from './reasoning.ts';
interface Binding {
  agent: string;
  profile: string;
  revision: string;
  root: string;
  account: string;
}
interface Service extends Binding {
  id: string;
  enabled: boolean;
}
interface Request extends Binding {
  service: string;
  job: string;
  at: number;
  expires: number;
  adapter: 'check-store' | 'inspect-field' | 'advance-cursor';
  field?: string;
  input?: string;
  previous?: number;
  expected?: Effect[];
}

export function verifyService(agent: string, r: Request, registry: Service[]) {
  if (!agent || r.agent !== agent || ![r.service, r.job, r.profile, r.revision, r.root, r.account].every(valid) || !Array.isArray(registry))
    throw Error('Missing ownership evidence');
  const owners = registry.filter((s) => s.id === r.service);
  const s = owners[0];
  if (
    owners.length !== 1 ||
    s.enabled !== true ||
    s.agent !== agent ||
    s.profile !== r.profile ||
    s.account !== r.account ||
    s.revision !== r.revision ||
    s.root !== r.root
  )
    throw Error('Ambiguous or changed service');
  return hash([agent, s.profile, s.id, s.root, s.account, s.revision]);
}
export async function runAdapter(h: Host, r: Request, registry: Service[], now = Date.now()) {
  const ownership = verifyService(h.agent, r, registry);
  if (
    ![r.at, r.expires, now].every(Number.isSafeInteger) ||
    r.at <= 0 ||
    r.at > now ||
    r.expires <= now ||
    r.expires - r.at > 86400000 ||
    !['check-store', 'inspect-field', 'advance-cursor'].includes(r.adapter)
  )
    throw Error('Invalid invocation');
  const v = controlVault(h, true),
    db = h.db;
  const binding = hash([h.agent, r.profile]),
    occurrence = hash([binding, r.job, r.at]);
  if (withdrawn(v, h.agent, [r.job, r.profile, r.service, r.revision, ownership])) throw Error('Revoked approval');
  db.exec('savepoint local_adapter');
  try {
    db.exec(
      'create table if not exists destination_profile(slot integer primary key check(slot=1),binding text not null);create table if not exists local_effects(occurrence text primary key,stream text,position integer,body text,unique(stream,position))',
    );
    if (
      db.prepare("select 1 from sqlite_master where name='identity_archive'").get() &&
      db.prepare('select profile from identity_archive where slot=1').get()?.profile !== r.profile
    )
      throw Error('Identity mismatch');
    db.prepare('insert or ignore into destination_profile values(1,?)').run(binding);
    if (db.prepare('select binding from destination_profile where slot=1').get()?.binding !== binding) throw Error('Profile mismatch');
    const effects: Effect[] = [];
    let position: number | null = null,
      stream: string | null = null;
    if (r.adapter === 'check-store') {
      if (
        r.field !== undefined ||
        r.input !== undefined ||
        r.previous !== undefined ||
        db.prepare('pragma quick_check(1)').get()?.quick_check !== 'ok'
      )
        throw Error('Store verification failed');
      effects.push({ kind: 'read', value: hash([binding, 'quick_check', 'ok']) });
    } else {
      const field = readField(h, r.field!, now);
      if (!field.provenance || field.provenance.profile !== r.profile || hash(field) !== r.input || withdrawn(v, h.agent, [r.input]))
        throw Error('Changed input');
      effects.push({ kind: 'read', value: r.input });
      if (r.adapter === 'advance-cursor') {
        stream = hash([binding, r.job, r.field]);
        const previous = Number(db.prepare('select coalesce(max(position),0) n from local_effects where stream=?').get(stream)?.n);
        if (r.previous !== previous || field.revision <= previous || !r.expected) throw Error('Stale or unreviewed cursor');
        position = field.revision;
        effects.push({ kind: 'cursor', value: hash([stream, previous, position, r.input]) });
      }
    }
    const proof = compareEffects(r.expected ?? effects, effects);
    const body = JSON.stringify({ ownership, proof, now, request: hash(r), effects });
    db.prepare('insert into local_effects values(?,?,?,?)').run(occurrence, stream, position, v.seal(body, occurrence));
    const row = db.prepare('select position,body from local_effects where occurrence=?').get(occurrence);
    if (row?.position !== position || v.unseal(String(row.body), occurrence) !== body) throw Error('Receipt mismatch');
    db.exec('release local_adapter');
    return { occurrence, ownership, effects, proof, compared: r.expected !== undefined };
  } catch (e) {
    db.exec('rollback to local_adapter; release local_adapter');
    throw e;
  }
}
