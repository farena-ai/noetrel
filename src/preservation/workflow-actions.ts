import { backup, DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync, rmSync, existsSync, lstatSync, realpathSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { floor, type Host } from './programs.ts';
import { seal, restore, digest, hashFile } from './vault.ts';
const hash = (x: unknown) => digest(JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? { integer: String(v) } : v)));
function state(db: DatabaseSync) {
  if (db.prepare('pragma quick_check(1)').get()?.quick_check !== 'ok') throw Error('Invalid restore');
  const tables = db
    .prepare(
      "select name,sql from sqlite_master where type='table' and sql not like 'CREATE VIRTUAL%' and name not like 'sqlite_%' order by name",
    )
    .all();
  const h = createHash('sha256');
  for (const { name, sql } of tables) {
    const t = String(name);
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(t)) throw Error('Unexpected table');
    h.update(hash([name, sql]));
    const st = db.prepare('select * from "' + t + '"');
    st.setReadBigInts(true);
    for (const row of st.iterate()) h.update(hash(row));
  }
  return { tables: tables.length, revision: h.digest('hex') };
}
export async function restoreTrial(h: Host, key: string, attachments: { id: string; hash: string }[] = []) {
  const marks = hash(floor(h)),
    initial = state(h.db);
  if (!key || key.length < 24 || attachments.length > 1000 || new Set(attachments.map((a) => a.id)).size !== attachments.length)
    throw Error('Invalid trial');
  const temp = mkdtempSync(join(h.dir, '.trial-')),
    root = join(temp, 'source'),
    file = join(temp, 'trial.enc'),
    copy = join(temp, 'restore');
  try {
    mkdirSync(root, { mode: 0o700 });
    const dbFile = join(root, 'sara.db');
    await backup(h.db, dbFile);
    const archived = join(root, 'stores');
    mkdirSync(archived, { mode: 0o700 });
    // Only explicitly reviewed sealed attachment bytes in the agent's private store.
    for (const a of attachments) {
      if (!/^[0-9a-f]{64}$/.test(a.id)) throw Error('Invalid attachment');
      const path = join(h.dir, 'private-records', 'attachments', a.id);
      if (
        realpathSync(path) !== join(realpathSync(h.dir), 'private-records', 'attachments', a.id) ||
        lstatSync(path).nlink !== 1 ||
        !lstatSync(path).isFile() ||
        hashFile(path) !== a.hash
      )
        throw Error('Changed attachment');
      copyFileSync(path, join(archived, a.id + '.sealed'));
    }
    await seal(root, file, key);
    await restore(file, copy, key);
    const restored = new DatabaseSync(join(copy, 'sara.db'), { readOnly: true });
    try {
      restored.exec('pragma trusted_schema=off;pragma query_only=on');
      const readback = state(restored);
      const blobs = attachments.map((a) => ({ id: a.id, hash: hashFile(join(copy, 'stores', a.id + '.sealed')) }));
      const check = hash([h.agent, initial, marks, attachments]),
        actual = hash([h.agent, readback, marks, blobs]);
      if (check !== actual || hash(floor(h)) !== marks || hash(state(h.db)) !== hash(initial))
        throw Error('Source changed during recovery');
      return {
        agent: h.agent,
        tables: initial.tables,
        backup: check,
        restored: actual,
        archive: hashFile(file),
        marks,
        attachments: blobs.length,
      };
    } finally {
      restored.close();
    }
  } finally {
    if (existsSync(temp)) rmSync(temp, { force: true, recursive: true, maxRetries: 5 });
  }
}
