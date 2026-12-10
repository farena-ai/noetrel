// 4.9.0: Backup Manager & Rollback UI backend for Settings → Updates.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

export interface BackupEntry {
  name: string;
  sizeBytes: number;
  mtimeIso: string;
}

export function backupsDirOf(dataDir: string): string {
  const linuxSystem = '/var/lib/sara/backups';
  if (process.platform === 'linux' && existsSync(linuxSystem)) return linuxSystem;
  return join(dataDir, 'backups');
}

export function listServerBackups(dataDir: string): { dir: string; backups: BackupEntry[] } {
  const dir = backupsDirOf(dataDir);
  if (!existsSync(dir)) return { dir, backups: [] };
  const rows: BackupEntry[] = [];
  for (const name of readdirSync(dir)) {
    try {
      const st = statSync(join(dir, name));
      if (!st.isFile() && !st.isDirectory()) continue;
      rows.push({ name, sizeBytes: st.size, mtimeIso: st.mtime.toISOString() });
    } catch {
      /* skip unreadable entries */
    }
  }
  rows.sort((a, b) => b.mtimeIso.localeCompare(a.mtimeIso));
  return { dir, backups: rows.slice(0, 50) };
}

export function createManualBackup(dataDir: string): { ok: boolean; name?: string; error?: string } {
  const dir = backupsDirOf(dataDir);
  mkdirSync(dir, { recursive: true });
  const dbFile = join(dataDir, 'sara.db');
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `manual-${stamp}.db`;
  if (!existsSync(dbFile)) {
    return { ok: false, error: 'Database file not found for backup.' };
  }
  try {
    copyFileSync(dbFile, join(dir, name));
    return { ok: true, name };
  } catch (err) {
    return { ok: false, error: (err as Error).message };
  }
}

export function pruneOldBackups(
  dataDir: string,
  keepCount = 10,
): { ok: boolean; removed: number; kept: number; failed?: number; error?: string } {
  const dir = backupsDirOf(dataDir);
  if (!existsSync(dir)) return { ok: true, removed: 0, kept: 0 };
  const rows: BackupEntry[] = [];
  for (const name of readdirSync(dir)) {
    try {
      const st = statSync(join(dir, name));
      if (!st.isFile() && !st.isDirectory()) continue;
      rows.push({ name, sizeBytes: st.size, mtimeIso: st.mtime.toISOString() });
    } catch {
      /* skip unreadable entries */
    }
  }
  rows.sort((a, b) => b.mtimeIso.localeCompare(a.mtimeIso));
  const keep = Math.max(1, Math.min(100, Math.round(keepCount)));
  const toDrop = rows.slice(keep);
  let removed = 0;
  let failed = 0;
  let firstErr: string | undefined;
  for (const b of toDrop) {
    try {
      rmSync(join(dir, b.name), { recursive: true, force: true });
      removed++;
    } catch (err) {
      failed++;
      if (!firstErr) firstErr = (err as Error).message;
    }
  }
  return {
    ok: failed === 0,
    removed,
    kept: rows.length - removed,
    ...(failed > 0 ? { failed, error: firstErr } : {}),
  };
}
