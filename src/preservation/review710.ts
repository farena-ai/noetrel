import { createPublicKey, verify } from 'node:crypto';
import { fingerprint as hash, valid } from './ledger78.ts';
import { controlVault, type Host } from './programs.ts';
import { withdrawn } from './reasoning.ts';
export interface Review {
  agent: string;
  profile: string;
  operator: string;
  reviewer: string;
}
export function verifyPlan(h: Host, p: Review, key: string, signature: string) {
  if (
    h.agent !== p.agent ||
    ![p.profile, p.operator, p.reviewer].every(valid) ||
    p.operator === p.reviewer ||
    typeof key !== 'string' ||
    !key.startsWith('-----BEGIN PUBLIC KEY-----') ||
    typeof signature !== 'string'
  )
    throw Error('Missing independent review');
  const pub = createPublicKey(key);
  if (
    pub.asymmetricKeyType !== 'ed25519' ||
    hash(pub.export({ type: 'spki', format: 'pem' })) !== p.reviewer ||
    !verify(null, Buffer.from(hash(p)), pub, Buffer.from(signature, 'base64'))
  )
    throw Error('Unapproved review');
  return hash(p);
}
export function pin(h: Host, profile: string, create = false) {
  if (!valid(profile)) throw Error('Profile required');
  const v = controlVault(h, create),
    bind = hash([h.agent, profile]);
  if (withdrawn(v, h.agent, [profile])) throw Error('Inactive profile');
  if (create) {
    if (
      h.db.prepare("select 1 from sqlite_master where name='identity_archive'").get() &&
      h.db.prepare('select profile from identity_archive where slot=1').get()?.profile !== profile
    )
      throw Error('Foreign identity');
    h.db.exec('create table if not exists destination_profile(slot integer primary key check(slot=1),binding text not null)');
    h.db.prepare('insert or ignore into destination_profile values(1,?)').run(bind);
  }
  if (h.db.prepare('select binding from destination_profile where slot=1').get()?.binding !== bind) throw Error('Foreign installation');
  return v;
}
export function atomic<T>(h: Host, act: () => T) {
  h.db.exec('savepoint isolated_review');
  try {
    const value = act();
    h.db.exec('release isolated_review');
    return value;
  } catch (e) {
    h.db.exec('rollback to isolated_review;release isolated_review');
    throw e;
  }
}
