import { deadlines } from './reasoning.ts';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
const magic = Buffer.from('NTRAGENT1');
export const privateScopes = ['owner', 'relationship', 'task', 'room', 'medication', 'appointment', 'measurement', 'document'] as const;
export type Scope = (typeof privateScopes)[number];
export interface PrivateRecord {
  id: string;
  scope: Scope;
  text: string;
  when: string;
  context?: string;
  source?: string;
  supersedes?: string;
  category?: string;
  subject?: string;
  speaker?: string;
  evidence?: string[];
  interpretation?: string;
  confidence?: number;
  counterevidence?: boolean;
  recordKey?: string;
  expires?: string;
  attachment?: string;
}
function derive(id: string, passphrase: string, salt: Buffer) {
  if (!/^[a-z0-9-]{4,40}$/.test(id) || passphrase.length < 24) throw Error('Invalid agent or recovery secret');
  return scryptSync(passphrase, Buffer.concat([salt, Buffer.from(id)]), 32, { N: 65536, maxmem: 128 * 1024 * 1024 });
}
function validate(rows: PrivateRecord[]) {
  const seen = new Map<string, PrivateRecord>();
  for (const r of rows) {
    if (
      !r ||
      typeof r.id !== 'string' ||
      !r.id ||
      (r.expires !== undefined && !Number.isFinite(Date.parse(r.expires))) ||
      (r.recordKey !== undefined && (typeof r.recordKey !== 'string' || !r.recordKey)) ||
      (r.confidence !== undefined && (!Number.isFinite(r.confidence) || r.confidence < 0 || r.confidence > 1)) ||
      (r.interpretation !== undefined && typeof r.interpretation !== 'string') ||
      (r.counterevidence !== undefined && typeof r.counterevidence !== 'boolean') ||
      (r.subject !== undefined && typeof r.subject !== 'string') ||
      (r.evidence !== undefined && (!Array.isArray(r.evidence) || r.evidence.some((x) => typeof x !== 'string'))) ||
      seen.has(r.id) ||
      !privateScopes.includes(r.scope) ||
      typeof r.text !== 'string' ||
      !r.text.trim() ||
      typeof r.when !== 'string' ||
      (['task', 'room'].includes(r.scope) ? !r.context?.trim() : r.context !== undefined) ||
      (r.attachment !== undefined && (r.scope !== 'document' || typeof r.attachment !== 'string')) ||
      (r.supersedes !== undefined &&
        (seen.get(r.supersedes)?.scope !== r.scope ||
          seen.get(r.supersedes)?.context !== r.context ||
          seen.get(r.supersedes)?.subject !== r.subject))
    )
      throw Error('Invalid private entry');
    seen.set(r.id, r);
  }
  return rows;
}
export function protectRecords(id: string, passphrase: string, rows: PrivateRecord[]) {
  const salt = randomBytes(16),
    iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derive(id, passphrase, salt), iv);
  cipher.setAAD(magic);
  return Buffer.concat([magic, salt, iv, cipher.update(JSON.stringify(validate(rows))), cipher.final(), cipher.getAuthTag()]);
}
export function openRecords(id: string, passphrase: string, blob: Buffer): PrivateRecord[] {
  if (blob.length < 55 || !blob.subarray(0, 9).equals(magic)) throw Error('Invalid protected file');
  const decipher = createDecipheriv('aes-256-gcm', derive(id, passphrase, blob.subarray(9, 25)), blob.subarray(25, 37));
  decipher.setAAD(magic);
  decipher.setAuthTag(blob.subarray(-16));
  return validate(JSON.parse(Buffer.concat([decipher.update(blob.subarray(37, -16)), decipher.final()]).toString('utf8')));
}
export function searchRecords(rows: PrivateRecord[], scope: Scope, context: string, cue: string) {
  const replaced = deadlines(rows);
  const words = cue.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  return rows
    .filter(
      (r) =>
        r.scope === scope &&
        (r.context ?? '') === context &&
        (replaced.get(r.id) ?? 0) > Date.now() &&
        (!r.expires || Date.parse(r.expires) > Date.now()) &&
        words.length &&
        words.every((w) => r.text.toLowerCase().includes(w)),
    )
    .sort((a, b) => b.when.localeCompare(a.when))
    .slice(0, 20);
}

const queueMagic = Buffer.from('NTRQUEUE1');
export function sealQueue(id: string, passphrase: string, rows: object) {
  const salt = randomBytes(16),
    iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', derive(id, passphrase, salt), iv);
  cipher.setAAD(queueMagic);
  return Buffer.concat([queueMagic, salt, iv, cipher.update(JSON.stringify(rows)), cipher.final(), cipher.getAuthTag()]);
}
export function openQueue(id: string, passphrase: string, blob: Buffer) {
  if (blob.length < 55 || !blob.subarray(0, 9).equals(queueMagic)) throw Error('Invalid protected file');
  const decipher = createDecipheriv('aes-256-gcm', derive(id, passphrase, blob.subarray(9, 25)), blob.subarray(25, 37));
  decipher.setAAD(queueMagic);
  decipher.setAuthTag(blob.subarray(-16));
  return JSON.parse(Buffer.concat([decipher.update(blob.subarray(37, -16)), decipher.final()]).toString('utf8'));
}
