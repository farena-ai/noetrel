import type { Vault } from '../vault.ts';
import { fingerprint, valid } from './ledger78.ts';

const chunk = 512 * 1024;
const max = 8 * 1024 * 1024;
const prefix = 'parts1:';

// An authenticated manifest binds position, declared size and the entire occurrence.
// Retain the vault's single-record limit and the original encoding for small receipts.
export function sealResult(v: Vault, context: string, value: string) {
  const bytes = Buffer.byteLength(value);
  if (bytes <= 1048576) return v.seal(value, context);
  if (bytes > max) throw Error('Monitor result exceeds storage budget');
  const raw = Buffer.from(value);
  if (raw.toString() !== value) throw Error('Invalid result encoding');
  const header = v.seal(JSON.stringify({ bytes, hash: fingerprint(value) }), 'result:' + context);
  const parts = [header];
  for (let offset = 0; offset < bytes; offset += chunk) {
    parts.push(v.seal(raw.subarray(offset, offset + chunk).toString('base64'), fingerprint([context, header, offset])));
  }
  return prefix + parts.join(':');
}

export function openResult(v: Vault, context: string, value: string) {
  if (!value.startsWith(prefix)) return v.unseal(value, context);
  if (value.length > max * 2) throw Error('Result too large');
  const [header, ...parts] = value.slice(prefix.length).split(':', 2 + max / chunk);
  const { bytes, hash } = JSON.parse(v.unseal(header, 'result:' + context));
  if (!Number.isSafeInteger(bytes) || bytes <= 1048576 || bytes > max || !valid(hash) || parts.length !== Math.ceil(bytes / chunk))
    throw Error('Invalid result manifest');
  const buffers = parts.map((p, i) => {
    const data = Buffer.from(v.unseal(p, fingerprint([context, header, i * chunk])), 'base64');
    if (data.length !== Math.min(chunk, bytes - i * chunk)) throw Error('Incomplete result');
    return data;
  });
  const body = Buffer.concat(buffers).toString();
  if (fingerprint(body) !== hash) throw Error('Changed result');
  return body;
}
