import { createPublicKey, sign, verify } from 'node:crypto';
import { realpathSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { hashFile } from './vault.ts';
import { controlVault, type Host } from './programs.ts';
import { withdrawn } from './reasoning.ts';
import { valid, fingerprint as hash } from './ledger78.ts';
interface Request {
  agent: string;
  profile: string;
  source: string;
  revision: string;
  operation: 'file-hash';
  object: string;
  issued: number;
  nonce: string;
}
interface Grant extends Request {
  client: string;
  expected: string;
  until: number;
}
function bytes(v: unknown) {
  return Buffer.from(hash(['host78', v]));
}
function check(r: Request) {
  if (
    !/^[a-z0-9-]{4,40}$/.test(r.agent) ||
    r.operation !== 'file-hash' ||
    ![r.object, r.profile, r.nonce, r.source, r.revision].every(valid) ||
    !Number.isSafeInteger(r.issued) ||
    Object.keys(r).length !== 8
  )
    throw Error('Invalid capability');
}
export function signRequest(request: Request, privateKey: string) {
  check(request);
  if (createPublicKey(privateKey).asymmetricKeyType !== 'ed25519') throw Error('Dedicated signing key required');
  return { request, signature: sign(null, bytes(request), privateKey).toString('base64') };
}
// This adapter has no command, URL, script, path argument, or message transport.
export function executeHost(h: Host, grant: Grant, message: ReturnType<typeof signRequest>, key: string, now = Date.now()) {
  const r = message.request;
  check(r);
  if (
    r.agent !== h.agent ||
    Object.entries(r).some(([k, x]) => grant[k as keyof Request] !== x) ||
    !valid(grant.expected) ||
    !Number.isSafeInteger(grant.until) ||
    now >= grant.until ||
    now < r.issued ||
    now - r.issued > 30000 ||
    createPublicKey(key).asymmetricKeyType !== 'ed25519' ||
    createPublicKey(grant.client).asymmetricKeyType !== 'ed25519' ||
    !verify(null, bytes(r), grant.client, Buffer.from(message.signature, 'base64'))
  )
    throw Error('Unapproved capability');
  const v = controlVault(h);
  if (withdrawn(v, h.agent, [r.object, r.source, r.revision])) throw Error('Revoked');
  const file = join(h.dir, r.object),
    st = lstatSync(file);
  if (st.nlink !== 1 || !st.isFile() || realpathSync(file) !== join(realpathSync(h.dir), r.object) || st.size > 64 * 1024 * 1024)
    throw Error('Unapproved object');
  const output = hashFile(file);
  if (output !== grant.expected) throw Error('Changed object');
  h.db.exec('create table if not exists adapter_nonce(nonce text primary key,request text)');
  h.db.prepare('insert into adapter_nonce values(?,?)').run(r.nonce, hash(r));
  const response = { request: hash(r), output, at: now };
  return { response, signature: sign(null, bytes(response), key).toString('base64') };
}
export function verifyHost(r: Request, p: ReturnType<typeof executeHost>, key: string, now = Date.now()) {
  check(r);
  if (
    p.response.request !== hash(r) ||
    !Number.isSafeInteger(p.response.at) ||
    p.response.at < r.issued ||
    now < p.response.at ||
    now - r.issued > 30000 ||
    !valid(p.response.output) ||
    createPublicKey(key).asymmetricKeyType !== 'ed25519' ||
    !verify(null, bytes(p.response), key, Buffer.from(p.signature, 'base64'))
  )
    throw Error('Unverified result');
  return p.response.output;
}
