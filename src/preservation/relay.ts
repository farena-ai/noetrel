// One operator-started request over an authenticated local pipe or SSH session.
// No daemon, shell commands, network listener, arbitrary paths or message sending.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { digest } from './vault.ts';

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
  if (
    !lstatSync(dir).isDirectory() ||
    !lstatSync(root).isDirectory() ||
    !lstatSync(path).isFile() ||
    lstatSync(path).nlink !== 1 ||
    lstatSync(path).size > 65536
  )
    throw Error('Unavailable');
  const bytes = readFileSync(path);
  if (bytes.length > 65536) throw Error('Unavailable');
  const response = {
    companion: id,
    nonce: req.nonce,
    hash: digest(bytes),
    ...(req.capability === 'read' ? { text: bytes.toString('utf8') } : {}),
  };
  return { privatePreservation: true, response, signature: sign(response, key) };
}

// Bind the response to a locally retained request. Consume the nonce before exposing text.
export function verifyResponse(req: Request, packet: ReturnType<typeof relay>, key: string, now = Date.now()) {
  const { response, signature } = packet;
  if (
    !Number.isSafeInteger(req.issued) ||
    Math.abs(now - req.issued) > 30000 ||
    !/^[a-f0-9]{32}$/.test(req.nonce) ||
    response.companion !== req.companion ||
    response.nonce !== req.nonce ||
    !/^[a-f0-9]{64}$/.test(signature) ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(sign(response, key))) ||
    !/^[a-f0-9]{64}$/.test(response.hash) ||
    !['read', 'availability'].includes(req.capability) ||
    (req.capability === 'read' ? typeof response.text !== 'string' || digest(response.text) !== response.hash : response.text !== undefined)
  )
    throw Error('Invalid relay response');
  return response;
}
