// Offline transfer only. Never follow source links, collect credentials or execute imported code.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import {
  openSync,
  closeSync,
  readSync,
  writeSync,
  statSync,
  lstatSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  existsSync,
  rmSync,
  renameSync,
  realpathSync,
} from 'node:fs';
import { dirname, join, relative, basename, sep } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

const magic = Buffer.from('PRESERVE1');
export const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const allowed =
  /^(?:stores\/[a-f0-9]{64}\.sealed|(?:SOUL|IDENTITY|CONSTITUTION|PERSONA|CHARACTER|TOOLS)\.md|memories\/(?:MEMORY|USER)\.md|cron\/jobs\.json|(?:skills|scripts|plugins|hooks)\/(?:[\w.-]+\/)*[\w.-]+\.(?:md|py|js|ts|sh)|(?:[\w.-]+\/)*[\w.-]+\.(?:db|sqlite|sqlite3))$/i;
function safe(name: string) {
  return (
    name.length < 1024 &&
    allowed.test(name) &&
    name
      .split('/')
      .every(
        (p) =>
          !/^\.|[.]$|^(?:con|nul|prn|aux|com\d|lpt\d)(?:\.|$)|backup|secret|credential|password|cookie|token|auth\.|\.bak\b|^node_modules$|^venv$|^\.git$/i.test(
            p,
          ),
      )
  );
}
export function inventory(home: string) {
  const files: string[] = [],
    omitted: string[] = [];
  function walk(dir: string, prefix: string) {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      const name = prefix + ent.name;
      if (
        ent.isDirectory() &&
        /^(?:memories|cron|skills|scripts|plugins|hooks|conversation_rooms|stores|state|continuity|working_set)(?:\/[\w.-]+)*$/i.test(
          name,
        ) &&
        !/backup|node_modules|venv|__pycache__/.test(name) &&
        name.split('/').length < 12
      )
        walk(join(dir, ent.name), name + '/');
      else if (
        ent.isFile() &&
        safe(name) &&
        !/(?:^|[._-])(?:pre[_-]|snapshot|copy\b|old\b|retired\b)/i.test(name) &&
        lstatSync(join(home, name)).nlink === 1
      )
        files.push(name);
      else omitted.push(name);
    }
  }
  walk(home, '');
  return { files: files.sort(), omitted: omitted.sort() };
}
export const database = (n: string) => /\.(?:db|sqlite|sqlite3)$/i.test(n);
function read(fd: number, size: number) {
  const buf = Buffer.alloc(size);
  for (let i = 0; i < size; ) {
    const n = readSync(fd, buf, i, size - i, null);
    if (!n) throw Error('Incomplete file');
    i += n;
  }
  return buf;
}
function write(fd: number, buf: Buffer) {
  for (let i = 0; i < buf.length; ) i += writeSync(fd, buf, i);
}
export function hashFile(path: string) {
  const fd = openSync(path, 'r'),
    h = createHash('sha256');
  try {
    for (let left = statSync(path).size; left > 0; left -= 1048576) h.update(read(fd, Math.min(1048576, left)));
    return h.digest('hex');
  } finally {
    closeSync(fd);
  }
}
export function readonlyDB(path: string) {
  const db = new DatabaseSync(path, { readOnly: true });
  db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
  return db;
}
function derive(key: string, salt: Buffer) {
  if (!key || key.length < 20) throw Error('Use a unique passphrase of at least 20 characters');
  return scryptSync(key, salt, 32, { N: 65536, maxmem: 128 * 1024 * 1024 });
}
export async function seal(home: string, path: string, key: string) {
  const { files } = inventory(home);
  if (!files.length || !relative(realpathSync(home), join(realpathSync(dirname(path)), basename(path))).startsWith('..' + sep))
    throw Error('Choose an output outside the source');
  const salt = randomBytes(16),
    iv = randomBytes(12);
  const enc = createCipheriv('aes-256-gcm', derive(key, salt), iv);
  const tmp = mkdtempSync(join(dirname(path), '.seal-'));
  let out: number | undefined;
  try {
    out = openSync(path, 'wx', 0o600);
    write(out, Buffer.concat([magic, salt, iv]));
    for (const name of files) {
      let src = join(home, name);
      if (!lstatSync(src).isFile()) throw Error('Source changed');
      if (database(name) && statSync(src).size) {
        const db = readonlyDB(src);
        try {
          src = join(tmp, 'copy');
          await backup(db, src);
        } finally {
          db.close();
        }
      }
      const size = statSync(src).size;
      const header = Buffer.from(JSON.stringify({ name, size }));
      const len = Buffer.alloc(4);
      len.writeUInt32BE(header.length);
      write(out, enc.update(Buffer.concat([len, header])));
      const fd = openSync(src, 'r');
      try {
        for (let left = size; left > 0; left -= 1048576) write(out, enc.update(read(fd, Math.min(left, 1048576))));
      } finally {
        closeSync(fd);
      }
      if (src === join(tmp, 'copy')) rmSync(src);
    }
    write(out, enc.final());
    write(out, enc.getAuthTag());
  } catch (e) {
    if (out !== undefined) {
      closeSync(out);
      out = undefined;
      rmSync(path, { force: true });
    }
    throw e;
  } finally {
    if (out !== undefined) closeSync(out);
    rmSync(tmp, { recursive: true, force: true });
  }
}
export async function restore(path: string, target: string, key: string) {
  if (existsSync(target)) throw Error('Restore requires a new directory');
  const tmp = mkdtempSync(join(dirname(target), '.restore-'));
  try {
    const fd = openSync(path, 'r');
    let left = statSync(path).size - magic.length - 44;
    try {
      if (!read(fd, magic.length).equals(magic)) throw Error('Unknown archive');
      const dec = createDecipheriv('aes-256-gcm', derive(key, read(fd, 16)), read(fd, 12));
      const take = (n: number) => {
        if (n > left || n < 0 || n > 1048576) throw Error('Invalid frame');
        left -= n;
        return dec.update(read(fd, n));
      };
      while (left > 0) {
        const { name, size } = JSON.parse(take(take(4).readUInt32BE()).toString());
        if (typeof name !== 'string' || !safe(name) || !Number.isSafeInteger(size) || size < 0 || size > left) throw Error('Invalid entry');
        const dest = join(tmp, name);
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        const out = openSync(dest, 'wx', 0o600);
        try {
          for (let n = size; n > 0; n -= 1048576) write(out, take(Math.min(n, 1048576)));
        } finally {
          closeSync(out);
        }
      }
      dec.setAuthTag(read(fd, 16));
      dec.final();
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, target);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
