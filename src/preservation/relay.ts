// One operator-started request over an authenticated local pipe or SSH session.
// No daemon, shell commands, network listener, arbitrary paths or message sending.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashFile } from './vault.ts';

export interface Request {
  companion: string;
  nonce: string;
  issued: number;
  capability: 'availability' | 'read';
}
export function sign(value: unknown, key: string) {
  if (!key || key.length < 32) throw Error('Use a dedicated high-entropy relay key');
  return createHmac('sha256', key).update(JSON.stringify(value)).digest('hex');
}
export function relay(dir: string, id: string, req: Request, signature: string, key: string, now = Date.now()) {
  if (
    !/^[a-z0-9-]{4,40}$/.test(id) ||
    req.companion !== id ||
    !/^[a-f0-9]{32}$/.test(req.nonce) ||
    !Number.isSafeInteger(req.issued) ||
    Math.abs(now - req.issued) > 30000 ||
    !['availability', 'read'].includes(req.capability) ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(req, key)))
  )
    throw Error('Invalid relay request');
  const root = join(dir, id),
    path = join(root, 'handoff.txt');
  if (!lstatSync(root).isDirectory() || !lstatSync(path).isFile() || lstatSync(path).size > 65536) throw Error('Unavailable');
  const response = {
    companion: id,
    nonce: req.nonce,
    hash: hashFile(path),
    ...(req.capability === 'read' ? { text: readFileSync(path, 'utf8') } : {}),
  };
  return { privatePreservation: true, response, signature: sign(response, key) };
}
