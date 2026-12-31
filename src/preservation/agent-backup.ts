// 9.4.2 Priority 3: Production per-agent encrypted backup, read-only verification, and isolated restoration.
// - Authenticated encryption: AES-256-GCM with scrypt KDF (N=65536) and AAD bound strictly to agentId.
// - WAL-aware SQLite VACUUM INTO snapshotting for every database inside the agent directory.
// - Strict cross-agent boundary: main agent backups exclude companions/, members/, community.db, backups/, logs/, tmp/, cache/.
// - Supports full and differential/incremental backups, preflight disk-capacity estimation, atomic writes
//   preserving previous valid backups on failure, symlink/hardlink/traversal/bomb guards, explicit opt-in retention
//   (destructive pruning OFF by default), zero plaintext credentials in logs or manifests, and independent
//   disposable-directory restore verification.
import { createCipheriv, createDecipheriv, createHash, randomBytes, scryptSync } from 'node:crypto';
import { constants as bufConstants } from 'node:buffer';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, gunzipSync, gzipSync } from 'node:zlib';
import { checkAgentRoot } from '../agent-boundary.ts';
import { readTar, writeTar } from '../backup.ts';
import type { AppContext } from '../chat.ts';
import type { Vault } from '../vault.ts';

export const AGENT_BACKUP_VAULT_KEY = 'agent-backup:passphrase';

export const AGENT_BACKUP_MAGIC = Buffer.from('NOETREL-ABAK1\0\0\0'); // 16 bytes
export const AGENT_BACKUP_VERSION = 1;
export const AGENT_BACKUPS_DIR = 'agent-backups';
export const AGENT_BACKUP_STATE_FILE = 'agent-backup-state.json';
/** Safe single-file & aggregate uncompressed limits for .nbak v1 archives (well below Node's 2 GiB Buffer cap). */
export const MAX_NBAK_V1_FILE_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const MAX_NBAK_V1_PAYLOAD_BYTES = 1536 * 1024 * 1024; // 1.5 GiB
export const MAX_NBAK_V1_ARCHIVE_BYTES = 1536 * 1024 * 1024; // 1.5 GiB

/** Top-level paths excluded from a single agent's backup so sibling companions, runtime caches, external recovery sets, and old archives never mix. */
const EXCLUDE_TOP = new Set([
  'companions',
  'members',
  'backups',
  'recovery',
  AGENT_BACKUPS_DIR,
  'tmp',
  'cache',
  'logs',
  'snapshots',
  'downloads',
  'service',
  'restore-staged',
  'carry-held',
  'first-token.txt',
  'community.db',
  'community.db-wal',
  'community.db-shm',
  'update-request',
  'update-status.json',
]);

const REBUILDABLE_DIRS = new Set(['node_modules', '.venv', 'venv', '__pycache__', '.cache', '.npm', '.pnpm-store']);

export interface AgentBackupConfig {
  /** Configurable scheduled backups; OFF by default until the owner explicitly enables them. */
  scheduledEnabled: boolean;
  /** Interval in hours when scheduledEnabled is true (default 24). */
  intervalHours: number;
  /** Include encrypted credential files (`vault.enc`, `master.key`) ONLY when explicitly opted in. */
  includeCredentials: boolean;
  /** Differential/incremental mode referencing the latest verified full backup for unchanged attachments. */
  preferIncremental: boolean;
  /** Destructive retention pruning is DISABLED by default unless the owner explicitly configures it. */
  autoPrune: boolean;
  /** Number of backups to retain when autoPrune is true (minimum 1; last verified backup is never deleted). */
  keepCount: number;
  /** Minimum extra disk headroom required in MiB beyond estimated archive size (default 128 MiB). */
  safetyMarginMiB: number;
}

export const DEFAULT_AGENT_BACKUP_CONFIG: AgentBackupConfig = {
  scheduledEnabled: false,
  intervalHours: 24,
  includeCredentials: false,
  preferIncremental: false,
  autoPrune: false,
  keepCount: 7,
  safetyMarginMiB: 128,
};

export const EXTERNAL_ARCHIVE_SIDECAR_FILE = '.noetrel-external-inventory.json';
export type ExternalArchiveCategory = 'external-archive' | 'non-migration-data';

export interface ExternalArchiveInventoryEntry {
  /** Opaque agent-bound reference ID: sha256(JSON.stringify(['noetrel-external-archive-ref-v1', agentId, relPath])). Never exposes private filenames or paths. */
  refId: string;
  /** Coarse non-identifying classification distinguishing migration source archives from pre-existing non-migration files under recovery/. */
  category: ExternalArchiveCategory;
  sizeBytes: number;
  sha256: string;
}

export interface ExternalArchiveInventory {
  format: 'noetrel-external-archive-inventory-v1';
  agentId: string;
  count: number;
  externalArchiveCount: number;
  nonMigrationCount: number;
  totalBytes: number;
  entries: ExternalArchiveInventoryEntry[];
  inventoryDigest: string;
}

export type RecoveryCompleteness =
  | 'complete-self-contained'
  | 'complete-with-external'
  | 'native-only-missing-external';

export interface ExternalArchiveRestoreReport {
  required: boolean;
  verified: boolean;
  restoredCount: number;
  expectedCount: number;
  totalBytes: number;
  inventoryDigest: string | null;
  reason?: string;
}

export interface ExternalArchiveFileInput {
  /** Relative path rooted under recovery/ (e.g. 'recovery/source.tar.gz.enc'). */
  relPath: string;
  /** Absolute or resolved path to the verified source file on disk. */
  file: string;
  /** Optional explicit agent binding asserted by the caller. */
  agentId?: string;
}

export interface RestoreAgentBackupResult {
  manifest: AgentBackupManifest;
  restoredFiles: number;
  restoredExternalFiles: number;
  sqliteIntegrityOk: boolean;
  restoredCandidateInactive: boolean;
  chainLength: number;
  /** True ONLY when the backup is self-contained OR every required external recovery/ file was cryptographically verified and restored. */
  completeRecovery: boolean;
  recoveryCompleteness: RecoveryCompleteness;
  externalArchiveReport: ExternalArchiveRestoreReport;
}

export interface AgentBackupManifest {
  format: 'noetrel-agent-backup';
  version: number;
  backupId: string;
  agentId: string;
  kind: 'full' | 'incremental';
  baseBackupId?: string;
  baseFileName?: string;
  chainDepth?: number;
  createdAt: string;
  saraVersion: string;
  includesCredentials: boolean;
  /** True when the native .nbak contains all non-excluded companion state (no external recovery/ files required). */
  selfContained?: boolean;
  fileCount: number;
  unchangedRefCount: number;
  totalSourceBytes: number;
  /** SHA-256 of every included file (zero secret values). */
  sums: Record<string, string>;
  /** For incremental backups: relative paths unchanged since baseBackupId mapped to their expected SHA-256. */
  unchangedRefs?: Record<string, string>;
  /** For incremental backups: relative paths that existed in baseManifest and were removed since then. */
  deletedPaths?: string[];
  /** Safe, agent-bound inventory of excluded recovery/ files (zero private filenames, paths, contents, or secrets). */
  externalArchives?: ExternalArchiveInventory;
  /** Row counts of key SQLite tables captured at snapshot time for restore verification. */
  dbCounts: Record<string, number>;
  /** Explicit limitations (e.g. excluded credentials, excluded recovery/ external archives, skipped symlinks). */
  coverageLimitations: string[];
  manifestDigest: string;
}

export interface AgentBackupState {
  config: AgentBackupConfig;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  lastBackupId: string | null;
  lastBackupFile: string | null;
  lastBackupKind: 'full' | 'incremental' | null;
  lastArchiveSizeBytes: number | null;
  lastVerifiedRestoreAt: string | null;
  lastVerifiedBackupId: string | null;
  lastVerifiedFile: string | null;
  lastRestoreDurationMs: number | null;
  lastPeakMemoryBytes: number | null;
  nextScheduledAt: string | null;
  recoveryChainValid: boolean;
  recoveryChainLength: number;
  recoveryChainFiles: string[];
  lastError: string | null;
  lastCoverageLimitations: string[];
}

export function cleanAgentBackupConfig(raw: unknown, base: AgentBackupConfig = DEFAULT_AGENT_BACKUP_CONFIG): AgentBackupConfig {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const clamp = (v: unknown, lo: number, hi: number, fb: number) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fb;
  };
  return {
    scheduledEnabled: typeof o.scheduledEnabled === 'boolean' ? o.scheduledEnabled : base.scheduledEnabled,
    intervalHours: o.intervalHours !== undefined ? clamp(o.intervalHours, 1, 720, base.intervalHours) : base.intervalHours,
    includeCredentials: typeof o.includeCredentials === 'boolean' ? o.includeCredentials : base.includeCredentials,
    preferIncremental: typeof o.preferIncremental === 'boolean' ? o.preferIncremental : base.preferIncremental,
    autoPrune: typeof o.autoPrune === 'boolean' ? o.autoPrune : base.autoPrune,
    keepCount: o.keepCount !== undefined ? clamp(o.keepCount, 1, 100, base.keepCount) : base.keepCount,
    safetyMarginMiB: o.safetyMarginMiB !== undefined ? clamp(o.safetyMarginMiB, 16, 4096, base.safetyMarginMiB) : base.safetyMarginMiB,
  };
}

export function agentBackupStatePath(agentDir: string): string {
  return join(agentDir, AGENT_BACKUPS_DIR, AGENT_BACKUP_STATE_FILE);
}

export function readAgentBackupState(agentDir: string): AgentBackupState {
  const p = agentBackupStatePath(agentDir);
  const empty: AgentBackupState = {
    config: { ...DEFAULT_AGENT_BACKUP_CONFIG },
    lastAttemptAt: null,
    lastSuccessAt: null,
    lastBackupId: null,
    lastBackupFile: null,
    lastBackupKind: null,
    lastArchiveSizeBytes: null,
    lastVerifiedRestoreAt: null,
    lastVerifiedBackupId: null,
    lastVerifiedFile: null,
    lastRestoreDurationMs: null,
    lastPeakMemoryBytes: null,
    nextScheduledAt: null,
    recoveryChainValid: false,
    recoveryChainLength: 0,
    recoveryChainFiles: [],
    lastError: null,
    lastCoverageLimitations: [],
  };
  if (!existsSync(p)) return empty;
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8')) as Partial<AgentBackupState>;
    return {
      ...empty,
      ...raw,
      config: cleanAgentBackupConfig(raw.config, DEFAULT_AGENT_BACKUP_CONFIG),
      recoveryChainFiles: Array.isArray(raw.recoveryChainFiles) ? raw.recoveryChainFiles.map(String) : [],
      lastCoverageLimitations: Array.isArray(raw.lastCoverageLimitations) ? raw.lastCoverageLimitations.map(String) : [],
    };
  } catch {
    return empty;
  }
}

export function writeAgentBackupState(agentDir: string, state: AgentBackupState): void {
  const dir = join(agentDir, AGENT_BACKUPS_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const p = agentBackupStatePath(agentDir);
  const tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, p);
}

function validateAgentId(agentId: string): void {
  if (!agentId || !/^[a-z0-9-]{4,40}$/.test(agentId)) throw Error('Invalid agent id');
}

function deriveKey(passphrase: string, salt: Buffer): Buffer {
  if (typeof passphrase !== 'string' || passphrase.trim().length < 20) {
    throw Error('Backup encryption key missing or too short (minimum 20 characters required)');
  }
  return scryptSync(passphrase, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 128 * 1024 * 1024 });
}

function aadFor(agentId: string): Buffer {
  return Buffer.from(JSON.stringify(['noetrel-agent-backup-v1', agentId]), 'utf8');
}

function isSqliteFile(full: string): boolean {
  try {
    const fd = openSync(full, 'r');
    try {
      const head = Buffer.alloc(16);
      return readSync(fd, head, 0, 16, 0) === 16 && head.toString('latin1') === 'SQLite format 3\0';
    } finally {
      closeSync(fd);
    }
  } catch {
    return false;
  }
}

function isCredentialFile(rel: string): boolean {
  const base = posix.basename(rel).toLowerCase();
  return (
    base === 'master.key' ||
    base === 'vault.enc' ||
    base === 'vault.json' ||
    base.endsWith('.key') ||
    base.endsWith('.pem') ||
    /secret|credential|password|token/i.test(base)
  );
}

function safeRelPath(rel: string): boolean {
  const norm = posix.normalize(rel);
  return !(
    !norm ||
    norm === '.' ||
    norm === '..' ||
    norm.startsWith('../') ||
    posix.isAbsolute(norm) ||
    /^[a-zA-Z]:/.test(norm) ||
    norm.includes('\\') ||
    norm.includes('\0')
  );
}

const HEX64_RE = /^[0-9a-f]{64}$/;

/** Bounded-memory streaming SHA-256 (4 MiB chunks) — safe on multi-GiB files well beyond Node's 2 GiB Buffer cap. */
export function sha256FileBounded(filePath: string, chunkBytes = 4 * 1024 * 1024): string {
  const hash = createHash('sha256');
  const buf = Buffer.allocUnsafe(Math.max(64 * 1024, chunkBytes));
  const fd = openSync(filePath, 'r');
  try {
    let bytesRead = 0;
    while ((bytesRead = readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

/** Opaque agent-bound reference ID for an excluded recovery/ file (never exposes private filenames or paths). */
export function externalArchiveRefId(agentId: string, relPath: string): string {
  const norm = posix.normalize(relPath.replaceAll('\\', '/'));
  return createHash('sha256').update(JSON.stringify(['noetrel-external-archive-ref-v1', agentId, norm])).digest('hex');
}

function classifyExternalRecoveryFile(relPath: string): ExternalArchiveCategory {
  const norm = relPath.toLowerCase();
  if (
    norm.startsWith('recovery/archives/') ||
    norm.startsWith('recovery/source/') ||
    /\.(enc|nbak|tar|gz|tgz|zip|zst|7z|dmg|iso|sha256|sig)$/.test(norm)
  ) {
    return 'external-archive';
  }
  return 'non-migration-data';
}

function buildExternalArchiveInventory(
  agentId: string,
  entries: ExternalArchiveInventoryEntry[],
): ExternalArchiveInventory {
  const sorted = [...entries].sort((a, b) => a.refId.localeCompare(b.refId));
  let externalArchiveCount = 0;
  let nonMigrationCount = 0;
  let totalBytes = 0;
  for (const e of sorted) {
    if (e.category === 'external-archive') externalArchiveCount++;
    else nonMigrationCount++;
    totalBytes += e.sizeBytes;
  }
  const core = {
    format: 'noetrel-external-archive-inventory-v1' as const,
    agentId,
    count: sorted.length,
    externalArchiveCount,
    nonMigrationCount,
    totalBytes,
    entries: sorted,
  };
  const inventoryDigest = createHash('sha256').update(JSON.stringify(core)).digest('hex');
  return { ...core, inventoryDigest };
}

function scanExternalRecoveryInventory(
  agentId: string,
  agentDir: string,
): { inventory?: ExternalArchiveInventory; skippedSymlinks: number; skippedHardlinks: number } {
  const recoveryRoot = join(agentDir, 'recovery');
  if (!existsSync(recoveryRoot)) return { skippedSymlinks: 0, skippedHardlinks: 0 };
  const rootLst = lstatSync(recoveryRoot);
  if (rootLst.isSymbolicLink()) return { skippedSymlinks: 1, skippedHardlinks: 0 };
  if (!rootLst.isDirectory()) return { skippedSymlinks: 0, skippedHardlinks: 0 };

  let skippedSymlinks = 0;
  let skippedHardlinks = 0;
  const entries: ExternalArchiveInventoryEntry[] = [];

  const walkRecovery = (dir: string) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (dir === recoveryRoot && ent.name === EXTERNAL_ARCHIVE_SIDECAR_FILE) {
        // Validate optional agent-bound sidecar if present, without double-counting it as a source file.
        try {
          const parsed = JSON.parse(readFileSync(join(dir, ent.name), 'utf8')) as { agentId?: string };
          if (parsed?.agentId && parsed.agentId !== agentId) {
            throw Error(`Foreign-agent external inventory sidecar detected in recovery/: belongs to ${parsed.agentId}, expected ${agentId}`);
          }
        } catch (err) {
          if (err instanceof Error && err.message.startsWith('Foreign-agent')) throw err;
        }
        continue;
      }
      const full = join(dir, ent.name);
      const rel = relative(agentDir, full).split(sep).join('/');
      if (!safeRelPath(rel) || !rel.startsWith('recovery/')) continue;
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }
      if (lst.isDirectory()) {
        walkRecovery(full);
      } else if (lst.isFile()) {
        if (lst.nlink !== 1) {
          skippedHardlinks++;
          continue;
        }
        entries.push({
          refId: externalArchiveRefId(agentId, rel),
          category: classifyExternalRecoveryFile(rel),
          sizeBytes: lst.size,
          sha256: sha256FileBounded(full),
        });
      }
    }
  };
  walkRecovery(recoveryRoot);

  if (entries.length === 0) return { skippedSymlinks, skippedHardlinks };
  return {
    inventory: buildExternalArchiveInventory(agentId, entries),
    skippedSymlinks,
    skippedHardlinks,
  };
}

function verifyManifestExternalInventory(manifest: AgentBackupManifest): void {
  const ext = manifest.externalArchives;
  if (!ext) {
    if (manifest.selfContained === false) {
      throw Error('Backup manifest marks selfContained=false without an externalArchives inventory');
    }
    return;
  }
  if (manifest.selfContained === true) {
    throw Error('Backup manifest marks selfContained=true while declaring required externalArchives');
  }
  if (ext.format !== 'noetrel-external-archive-inventory-v1') {
    throw Error('Unsupported external archive inventory format in backup manifest');
  }
  if (ext.agentId !== manifest.agentId) {
    throw Error(`External archive inventory agent mismatch: ${ext.agentId} !== ${manifest.agentId}`);
  }
  if (!Array.isArray(ext.entries) || ext.count !== ext.entries.length || ext.count < 1) {
    throw Error('Corrupted external archive inventory entry count in backup manifest');
  }
  let extCount = 0;
  let nonMigCount = 0;
  let totalBytes = 0;
  const seenRefs = new Set<string>();
  for (const e of ext.entries) {
    if (!e || typeof e.refId !== 'string' || !HEX64_RE.test(e.refId) || seenRefs.has(e.refId)) {
      throw Error('Invalid or duplicate refId in external archive inventory');
    }
    if (!HEX64_RE.test(String(e.sha256 ?? ''))) {
      throw Error('Invalid SHA-256 digest in external archive inventory');
    }
    if (!Number.isSafeInteger(e.sizeBytes) || e.sizeBytes < 0) {
      throw Error('Invalid byte count in external archive inventory');
    }
    if (e.category === 'external-archive') extCount++;
    else if (e.category === 'non-migration-data') nonMigCount++;
    else throw Error('Invalid category in external archive inventory');
    seenRefs.add(e.refId);
    totalBytes += e.sizeBytes;
  }
  if (extCount !== ext.externalArchiveCount || nonMigCount !== ext.nonMigrationCount || totalBytes !== ext.totalBytes) {
    throw Error('External archive inventory summary totals do not match entries');
  }
  const { inventoryDigest, ...core } = ext;
  const recomputed = createHash('sha256').update(JSON.stringify(core)).digest('hex');
  if (recomputed !== inventoryDigest) {
    throw Error('External archive inventory digest mismatch');
  }
}

/** Writes an optional agent-bound sidecar inside an external archive directory (contains zero filenames or secrets). */
export function writeExternalArchiveSidecar(externalDir: string, inventory: ExternalArchiveInventory): string {
  mkdirSync(externalDir, { recursive: true, mode: 0o700 });
  const out = join(externalDir, EXTERNAL_ARCHIVE_SIDECAR_FILE);
  writeFileSync(out, JSON.stringify(inventory, null, 2) + '\n', { mode: 0o600 });
  return out;
}

interface VerifiedExternalSourceFile {
  relPath: string;
  srcFile: string;
  refId: string;
  sizeBytes: number;
  sha256: string;
}

function collectAndVerifyExternalSources(opts: {
  manifest: AgentBackupManifest;
  expectedAgentId: string;
  externalArchiveDir?: string;
  externalArchives?: ExternalArchiveFileInput[];
  externalArchiveAgentId?: string;
  requireCompleteRecovery?: boolean;
}): {
  filesToCopy: VerifiedExternalSourceFile[];
  completeRecovery: boolean;
  recoveryCompleteness: RecoveryCompleteness;
  externalArchiveReport: ExternalArchiveRestoreReport;
} {
  const ext = opts.manifest.externalArchives;
  const hasExternalInput = Boolean(opts.externalArchiveDir || (opts.externalArchives && opts.externalArchives.length > 0));

  if (!ext) {
    // Self-contained backup: must NOT spuriously require external files.
    if (opts.externalArchiveAgentId && opts.externalArchiveAgentId !== opts.expectedAgentId) {
      throw Error(`Foreign-agent external archive set rejected: belongs to ${opts.externalArchiveAgentId}, expected ${opts.expectedAgentId}`);
    }
    if (opts.externalArchiveDir && existsSync(opts.externalArchiveDir)) {
      const sidecarPath = join(opts.externalArchiveDir, EXTERNAL_ARCHIVE_SIDECAR_FILE);
      if (existsSync(sidecarPath)) {
        const sc = JSON.parse(readFileSync(sidecarPath, 'utf8')) as { agentId?: string };
        if (sc?.agentId && sc.agentId !== opts.expectedAgentId) {
          throw Error(`Foreign-agent external archive directory rejected: belongs to ${sc.agentId}, expected ${opts.expectedAgentId}`);
        }
      }
      const extra = readdirSync(opts.externalArchiveDir).filter((n) => n !== EXTERNAL_ARCHIVE_SIDECAR_FILE);
      if (extra.length > 0) {
        throw Error('Unexpected external archive files supplied for a self-contained backup');
      }
    }
    if (opts.externalArchives && opts.externalArchives.length > 0) {
      throw Error('Unexpected external archive entries supplied for a self-contained backup');
    }
    return {
      filesToCopy: [],
      completeRecovery: true,
      recoveryCompleteness: 'complete-self-contained',
      externalArchiveReport: {
        required: false,
        verified: true,
        restoredCount: 0,
        expectedCount: 0,
        totalBytes: 0,
        inventoryDigest: null,
      },
    };
  }

  // Backup requires external recovery/ files!
  if (!hasExternalInput) {
    const reason = `Native .nbak restored without ${ext.count} required external recovery/ file(s) (${ext.totalBytes} bytes, inventoryDigest=${ext.inventoryDigest}); native-only restore is NOT a complete recovery of source history.`;
    if (opts.requireCompleteRecovery) {
      throw Error(`Incomplete recovery refused: ${reason}`);
    }
    return {
      filesToCopy: [],
      completeRecovery: false,
      recoveryCompleteness: 'native-only-missing-external',
      externalArchiveReport: {
        required: true,
        verified: false,
        restoredCount: 0,
        expectedCount: ext.count,
        totalBytes: ext.totalBytes,
        inventoryDigest: ext.inventoryDigest,
        reason,
      },
    };
  }

  if (opts.externalArchiveAgentId && opts.externalArchiveAgentId !== opts.expectedAgentId) {
    throw Error(`Foreign-agent external archive set rejected: belongs to ${opts.externalArchiveAgentId}, expected ${opts.expectedAgentId}`);
  }
  if (ext.agentId !== opts.expectedAgentId) {
    throw Error(`Cross-agent external archive inventory mismatch: belongs to ${ext.agentId}, expected ${opts.expectedAgentId}`);
  }

  const candidates: { relPath: string; srcFile: string }[] = [];
  const seenRelPaths = new Set<string>();

  if (opts.externalArchiveDir) {
    if (!existsSync(opts.externalArchiveDir)) {
      throw Error('External archive directory not found');
    }
    const dirLst = lstatSync(opts.externalArchiveDir);
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
      throw Error('External archive source must be a regular directory (symlinks are rejected)');
    }
    const sidecarPath = join(opts.externalArchiveDir, EXTERNAL_ARCHIVE_SIDECAR_FILE);
    if (existsSync(sidecarPath)) {
      const scLst = lstatSync(sidecarPath);
      if (scLst.isSymbolicLink() || !scLst.isFile()) {
        throw Error('Unsafe external archive inventory sidecar');
      }
      const sc = JSON.parse(readFileSync(sidecarPath, 'utf8')) as Partial<ExternalArchiveInventory>;
      if (sc.agentId && sc.agentId !== opts.expectedAgentId) {
        throw Error(`Foreign-agent external archive directory rejected: belongs to ${sc.agentId}, expected ${opts.expectedAgentId}`);
      }
      if (sc.inventoryDigest && sc.inventoryDigest !== ext.inventoryDigest) {
        throw Error('External archive directory inventory digest does not match backup manifest');
      }
    }
    const walkExt = (dir: string) => {
      for (const ent of readdirSync(dir, { withFileTypes: true })) {
        if (dir === opts.externalArchiveDir && ent.name === EXTERNAL_ARCHIVE_SIDECAR_FILE) continue;
        const full = join(dir, ent.name);
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) {
          throw Error('Symbolic link rejected in external archive directory');
        }
        if (lst.isDirectory()) {
          walkExt(full);
        } else if (lst.isFile()) {
          if (lst.nlink !== 1) throw Error('Multi-link file rejected in external archive directory');
          const sub = relative(opts.externalArchiveDir!, full).split(sep).join('/');
          const relPath = `recovery/${sub}`;
          if (!safeRelPath(relPath) || !relPath.startsWith('recovery/')) {
            throw Error('Unsafe path in external archive directory');
          }
          if (seenRelPaths.has(relPath)) throw Error('Duplicate external archive entry detected');
          seenRelPaths.add(relPath);
          candidates.push({ relPath, srcFile: full });
        }
      }
    };
    walkExt(opts.externalArchiveDir);
  }

  if (opts.externalArchives) {
    for (const item of opts.externalArchives) {
      if (item.agentId && item.agentId !== opts.expectedAgentId) {
        throw Error(`Foreign-agent external archive entry rejected: belongs to ${item.agentId}, expected ${opts.expectedAgentId}`);
      }
      const norm = posix.normalize(item.relPath.replaceAll('\\', '/'));
      const relPath = norm.startsWith('recovery/') ? norm : `recovery/${norm}`;
      if (!safeRelPath(relPath) || !relPath.startsWith('recovery/')) {
        throw Error('Unsafe relative path in external archive entry');
      }
      if (seenRelPaths.has(relPath)) throw Error('Duplicate external archive entry supplied');
      if (!existsSync(item.file)) throw Error('Missing external archive source file');
      const lst = lstatSync(item.file);
      if (lst.isSymbolicLink() || !lst.isFile() || lst.nlink !== 1) {
        throw Error('External archive entry must be a regular single-link file');
      }
      seenRelPaths.add(relPath);
      candidates.push({ relPath, srcFile: item.file });
    }
  }

  const expectedByRef = new Map<string, ExternalArchiveInventoryEntry>();
  const expectedShas = new Set<string>();
  for (const e of ext.entries) {
    expectedByRef.set(e.refId, e);
    expectedShas.add(e.sha256);
  }

  const matchedRefs = new Set<string>();
  const filesToCopy: VerifiedExternalSourceFile[] = [];

  for (const cand of candidates) {
    const refId = externalArchiveRefId(opts.expectedAgentId, cand.relPath);
    const expected = expectedByRef.get(refId);
    if (!expected) {
      throw Error(
        `Unexpected, relocated, or foreign-agent external file in recovery/ (refId=${refId.slice(0, 12)}... does not belong to agent ${opts.expectedAgentId} backup inventory)`,
      );
    }
    const sizeBytes = statSync(cand.srcFile).size;
    const sha256 = sha256FileBounded(cand.srcFile);
    if (sizeBytes !== expected.sizeBytes || sha256 !== expected.sha256) {
      if (expectedShas.has(sha256)) {
        throw Error(`Swapped external file detected in recovery/ (refId=${refId.slice(0, 12)}... contains bytes from a different inventory entry)`);
      }
      throw Error(`Corrupted or mismatched external file in recovery/ (refId=${refId.slice(0, 12)}...)`);
    }
    matchedRefs.add(refId);
    filesToCopy.push({ relPath: cand.relPath, srcFile: cand.srcFile, refId, sizeBytes, sha256 });
  }

  if (matchedRefs.size !== ext.entries.length) {
    const missing = ext.entries.length - matchedRefs.size;
    throw Error(`Missing ${missing} required external file(s) from recovery/ (verified ${matchedRefs.size}/${ext.entries.length})`);
  }

  return {
    filesToCopy,
    completeRecovery: true,
    recoveryCompleteness: 'complete-with-external',
    externalArchiveReport: {
      required: true,
      verified: true,
      restoredCount: filesToCopy.length,
      expectedCount: ext.count,
      totalBytes: ext.totalBytes,
      inventoryDigest: ext.inventoryDigest,
    },
  };
}

function renameWithRetry(src: string, dst: string): void {
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (attempt < 5 && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        const until = Date.now() + 25 * (attempt + 1);
        while (Date.now() < until) {
          /* brief sync backoff for Windows antivirus / SQLite handle release */
        }
        continue;
      }
      throw err;
    }
  }
}

function inspectRestoredSqlite(
  targetDir: string,
  expectedAgentId: string,
  manifest: AgentBackupManifest,
): { sqliteIntegrityOk: boolean; restoredCandidateInactive: boolean } {
  const restoredDb = join(targetDir, 'sara.db');
  if (!existsSync(restoredDb)) {
    return { sqliteIntegrityOk: true, restoredCandidateInactive: true };
  }
  const db = new DatabaseSync(restoredDb, { readOnly: true });
  try {
    const chk = db.prepare('PRAGMA integrity_check(1)').get() as { integrity_check?: string } | undefined;
    const sqliteIntegrityOk = chk?.integrity_check === 'ok';
    if (!sqliteIntegrityOk) throw Error('Restored SQLite database failed integrity_check');
    const fk = db.prepare('PRAGMA foreign_key_check').all();
    if (fk.length > 0) throw Error(`Restored SQLite database has ${fk.length} foreign key violation(s)`);
    for (const [tbl, expected] of Object.entries(manifest.dbCounts)) {
      const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tbl);
      const actual = exists ? Number((db.prepare(`SELECT count(*) n FROM ${tbl}`).get() as { n: number }).n) : 0;
      if (actual !== expected) throw Error(`Restored table count mismatch for ${tbl}: expected ${expected}, got ${actual}`);
    }
    let restoredCandidateInactive = true;
    const hasLease = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='migration_lease'").get());
    if (hasLease) {
      const row = db.prepare('SELECT phase, holder FROM migration_lease WHERE agent = ?').get(expectedAgentId) as
        | { phase?: string; holder?: string }
        | undefined;
      if (row && (row.phase === 'cutover-active' || row.holder === 'candidate')) {
        restoredCandidateInactive = false;
      }
    }
    return { sqliteIntegrityOk, restoredCandidateInactive };
  } finally {
    db.close();
  }
}

export interface DiskEstimate {
  sourceBytes: number;
  estimatedRequiredBytes: number;
  estimatedTempRequiredBytes: number;
  availableBytes: number;
  tempAvailableBytes: number;
  sufficient: boolean;
  destinationSufficient: boolean;
  tempSufficient: boolean;
}

export function estimateAgentBackupSpace(
  agentDir: string,
  opts: {
    safetyMarginMiB?: number;
    availableBytesProbe?: (dir: string) => number;
    tempAvailableBytesProbe?: (dir: string) => number;
  } = {},
): DiskEstimate {
  checkAgentRoot(agentDir);
  let sourceBytes = 0;
  const walkSize = (dir: string, isRoot: boolean) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (isRoot && (EXCLUDE_TOP.has(ent.name) || ent.name.startsWith('before-restore-'))) continue;
      if (ent.isSymbolicLink()) continue;
      const full = join(dir, ent.name);
      if (ent.isDirectory()) {
        if (REBUILDABLE_DIRS.has(ent.name)) continue;
        walkSize(full, false);
      } else if (ent.isFile()) {
        try {
          sourceBytes += statSync(full).size;
        } catch {
          /* skip disappeared */
        }
      }
    }
  };
  walkSize(agentDir, true);
  const margin = Math.max(16, opts.safetyMarginMiB ?? 128) * 1024 * 1024;
  // Destination needs archive + atomic partial headroom; temp FS needs SQLite VACUUM INTO snapshot + disposable restore drill.
  const estimatedRequiredBytes = Math.ceil(sourceBytes * 1.35) + margin;
  const estimatedTempRequiredBytes = Math.ceil(sourceBytes * 1.25) + Math.min(margin, 64 * 1024 * 1024);
  const probe = (target: string, fn?: (d: string) => number) => {
    if (fn) return fn(target);
    try {
      const st = statfsSync(target);
      return Number(st.bavail) * Number(st.bsize);
    } catch {
      return -1;
    }
  };
  const availableBytes = probe(agentDir, opts.availableBytesProbe);
  const tempAvailableBytes = probe(tmpdir(), opts.tempAvailableBytesProbe ?? opts.availableBytesProbe);
  const destinationSufficient = availableBytes >= estimatedRequiredBytes;
  const tempSufficient = tempAvailableBytes >= estimatedTempRequiredBytes;
  return {
    sourceBytes,
    estimatedRequiredBytes,
    estimatedTempRequiredBytes,
    availableBytes,
    tempAvailableBytes,
    destinationSufficient,
    tempSufficient,
    sufficient: destinationSufficient && tempSufficient,
  };
}

export interface CreateAgentBackupOptions {
  agentId: string;
  agentDir: string;
  outFile: string;
  passphrase: string;
  saraVersion?: string;
  includeCredentials?: boolean;
  now?: Date;
  /** Optional base backup manifest for differential/incremental backup. */
  baseManifest?: AgentBackupManifest;
  /** Optional filename of the immediate base archive in the same directory. */
  baseFileName?: string;
  safetyMarginMiB?: number;
  availableBytesProbe?: (dir: string) => number;
  tempAvailableBytesProbe?: (dir: string) => number;
  /** Test hook: simulate interruption mid-write to verify atomic preservation of previous valid backups. */
  simulateInterruptAfterHeader?: boolean;
}

/**
 * Creates an authenticated encrypted per-agent backup (.nbak).
 * Writes atomically via `.partial`, preserving any previous valid backup if anything fails.
 */
export function createAgentBackup(opts: CreateAgentBackupOptions): AgentBackupManifest {
  validateAgentId(opts.agentId);
  checkAgentRoot(opts.agentDir);
  if (!existsSync(opts.agentDir)) throw Error('Agent directory not found');
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const key = deriveKey(opts.passphrase, salt);

  // Preflight disk-capacity estimation covering BOTH destination and temp filesystems BEFORE any snapshot or write.
  const space = estimateAgentBackupSpace(opts.agentDir, {
    ...(opts.safetyMarginMiB !== undefined ? { safetyMarginMiB: opts.safetyMarginMiB } : {}),
    ...(opts.availableBytesProbe ? { availableBytesProbe: opts.availableBytesProbe } : {}),
    ...(opts.tempAvailableBytesProbe ? { tempAvailableBytesProbe: opts.tempAvailableBytesProbe } : {}),
  });
  if (!space.destinationSufficient) {
    throw Error(`Insufficient disk capacity on destination: need ${space.estimatedRequiredBytes} bytes, available ${space.availableBytes} bytes`);
  }
  if (!space.tempSufficient) {
    throw Error(`Insufficient disk capacity on temporary filesystem: need ${space.estimatedTempRequiredBytes} bytes, available ${space.tempAvailableBytes} bytes`);
  }

  const includeCredentials = Boolean(opts.includeCredentials);
  const limitations: string[] = [];
  if (!includeCredentials) limitations.push('Encrypted vault/master credential files excluded (includeCredentials=false).');

  const files: { rel: string; full: string; mode: number }[] = [];
  const dbs = new Set<string>();
  let skippedSymlinks = 0;
  let skippedHardlinks = 0;

  const walk = (dir: string, isRoot: boolean) => {
    for (const ent of readdirSync(dir, { withFileTypes: true })) {
      if (isRoot && (EXCLUDE_TOP.has(ent.name) || ent.name.startsWith('before-restore-'))) continue;
      const full = join(dir, ent.name);
      const rel = relative(opts.agentDir, full).split(sep).join('/');
      if (!safeRelPath(rel)) continue;
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        skippedSymlinks++;
        continue;
      }
      if (lst.isDirectory()) {
        if (REBUILDABLE_DIRS.has(ent.name)) continue;
        walk(full, false);
      } else if (lst.isFile()) {
        if (lst.nlink !== 1) {
          skippedHardlinks++;
          continue;
        }
        if (!includeCredentials && isCredentialFile(rel)) continue;
        const dbMatch = /^(.*\.db)(-wal|-shm)?$/.exec(rel);
        if (dbMatch) {
          const baseFull = dbMatch[2] ? full.slice(0, -dbMatch[2].length) : full;
          if (existsSync(baseFull) && isSqliteFile(baseFull)) {
            dbs.add(dbMatch[1]);
            continue;
          }
        }
        files.push({ rel, full, mode: lst.mode & 0o777 });
      }
    }
  };
  walk(opts.agentDir, true);

  if (skippedSymlinks) limitations.push(`Skipped ${skippedSymlinks} symbolic link(s) for safety.`);
  if (skippedHardlinks) limitations.push(`Skipped ${skippedHardlinks} multi-link file(s) for safety.`);

  // Scan excluded recovery/ tree using bounded-memory streaming SHA-256 so operators always know
  // whether the native .nbak is self-contained and have a safe, agent-bound external inventory
  // (zero private filenames, paths, contents, or secrets) without silently omitting pre-existing data.
  const extScan = scanExternalRecoveryInventory(opts.agentId, opts.agentDir);
  if (extScan.inventory) {
    const ext = extScan.inventory;
    const detailParts: string[] = [];
    if (ext.externalArchiveCount > 0) detailParts.push(`${ext.externalArchiveCount} external source archive(s)`);
    if (ext.nonMigrationCount > 0) detailParts.push(`${ext.nonMigrationCount} non-migration file(s)`);
    limitations.push(
      `Excluded recovery/ tree from native .nbak (${ext.count} file(s), ${ext.totalBytes} bytes: ${detailParts.join(', ')}). Native .nbak alone is NOT a complete recovery of recovery/ or external source history; combined recovery requires all matching verified external files (inventoryDigest=${ext.inventoryDigest}).`,
    );
  }
  if (extScan.skippedSymlinks) {
    limitations.push(`Excluded ${extScan.skippedSymlinks} symbolic link(s) inside recovery/ for safety.`);
  }
  if (extScan.skippedHardlinks) {
    limitations.push(`Excluded ${extScan.skippedHardlinks} multi-link file(s) inside recovery/ for safety.`);
  }

  // Preflight large-file & aggregate payload cap check BEFORE any readFileSync / writeTar allocation!
  let projectedPayloadBytes = 0;
  for (const rel of dbs) {
    const sz = statSync(join(opts.agentDir, ...rel.split('/'))).size;
    if (sz > MAX_NBAK_V1_FILE_BYTES) {
      throw Error(
        `SQLite database '${rel}' (${sz} bytes) exceeds .nbak v1 single-file creation limit (${MAX_NBAK_V1_FILE_BYTES} bytes / 1 GiB). Keep large external archives separated under recovery/ with verified external inventory.`,
      );
    }
    projectedPayloadBytes += sz;
  }
  for (const f of files) {
    const sz = statSync(f.full).size;
    if (sz > MAX_NBAK_V1_FILE_BYTES) {
      throw Error(
        `File '${f.rel}' (${sz} bytes) exceeds .nbak v1 single-file creation limit (${MAX_NBAK_V1_FILE_BYTES} bytes / 1 GiB). Keep large static or external source archives under recovery/ so they are tracked in the agent-bound external archive inventory outside .nbak.`,
      );
    }
    projectedPayloadBytes += sz;
  }
  if (projectedPayloadBytes > MAX_NBAK_V1_PAYLOAD_BYTES) {
    throw Error(
      `Aggregate backup payload (${projectedPayloadBytes} bytes) exceeds .nbak v1 creation limit (${MAX_NBAK_V1_PAYLOAD_BYTES} bytes / 1.5 GiB). Keep large static or external source archives separated under recovery/ so they are verified via the external archive inventory outside .nbak.`,
    );
  }

  const snapDir = mkdtempSync(join(tmpdir(), `noetrel-abak-${opts.agentId}-`));
  const tarEntries: { path: string; data: Buffer; mode: number }[] = [];
  const sums: Record<string, string> = {};
  const unchangedRefs: Record<string, string> = {};
  const dbCounts: Record<string, number> = {};
  let totalSourceBytes = 0;

  try {
    // 1. WAL-aware consistent SQLite snapshots via VACUUM INTO.
    let dbIdx = 0;
    for (const rel of [...dbs].sort()) {
      const srcPath = join(opts.agentDir, ...rel.split('/'));
      const snapPath = join(snapDir, `snap-${dbIdx++}.db`);
      const db = new DatabaseSync(srcPath);
      try {
        db.exec('PRAGMA busy_timeout = 5000');
        db.prepare('VACUUM INTO ?').run(snapPath);
        if (rel === 'sara.db') {
          for (const tbl of ['conversations', 'messages', 'memories', 'native_work', 'history_archive']) {
            const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(tbl);
            dbCounts[tbl] = exists ? Number((db.prepare(`SELECT count(*) n FROM ${tbl}`).get() as { n: number }).n) : 0;
          }
        }
      } finally {
        db.close();
      }
      const data = readFileSync(snapPath);
      const sha = createHash('sha256').update(data).digest('hex');
      totalSourceBytes += data.length;
      sums[rel] = sha;
      // Always include consistent SQLite databases in full (never diff raw SQLite pages).
      tarEntries.push({ path: rel, data, mode: 0o600 });
    }

    // 2. Regular agent files (differential deduplication against verified baseManifest when provided).
    const baseSums = opts.baseManifest?.agentId === opts.agentId ? opts.baseManifest.sums : undefined;
    for (const f of files.sort((a, b) => a.rel.localeCompare(b.rel))) {
      const data = readFileSync(f.full);
      const sha = createHash('sha256').update(data).digest('hex');
      totalSourceBytes += data.length;
      sums[f.rel] = sha;
      if (baseSums && baseSums[f.rel] === sha) {
        unchangedRefs[f.rel] = sha;
        continue;
      }
      tarEntries.push({ path: f.rel, data, mode: f.mode || 0o600 });
    }

    const now = opts.now ?? new Date();
    const isInc = Boolean(baseSums && opts.baseManifest);
    const deletedPaths = isInc && baseSums ? Object.keys(baseSums).filter((k) => !(k in sums)).sort() : [];
    const backupId = `abak-${opts.agentId}-${now.toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`;
    const coreManifest = {
      format: 'noetrel-agent-backup' as const,
      version: AGENT_BACKUP_VERSION,
      backupId,
      agentId: opts.agentId,
      kind: isInc ? ('incremental' as const) : ('full' as const),
      ...(isInc ? { baseBackupId: opts.baseManifest!.backupId } : {}),
      ...(isInc && opts.baseFileName ? { baseFileName: opts.baseFileName } : {}),
      ...(isInc ? { chainDepth: (opts.baseManifest!.chainDepth ?? 0) + 1 } : { chainDepth: 0 }),
      createdAt: now.toISOString(),
      saraVersion: opts.saraVersion ?? 'unknown',
      includesCredentials: includeCredentials,
      selfContained: !extScan.inventory,
      fileCount: tarEntries.length,
      unchangedRefCount: Object.keys(unchangedRefs).length,
      totalSourceBytes,
      sums,
      ...(isInc ? { unchangedRefs, deletedPaths } : {}),
      ...(extScan.inventory ? { externalArchives: extScan.inventory } : {}),
      dbCounts,
      coverageLimitations: limitations,
    };
    const manifestDigest = createHash('sha256').update(JSON.stringify(coreManifest)).digest('hex');
    const manifest: AgentBackupManifest = { ...coreManifest, manifestDigest };

    const allEntries = [
      { path: 'AGENT_BACKUP_MANIFEST.json', data: Buffer.from(JSON.stringify(manifest, null, 2)), mode: 0o600 },
      ...tarEntries,
    ];
    const tarBuf = writeTar(allEntries, Math.floor(now.getTime() / 1000));
    const gzBuf = gzipSync(tarBuf, { level: 6 });

    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aadFor(opts.agentId));
    const encPayload = Buffer.concat([cipher.update(gzBuf), cipher.final()]);
    const authTag = cipher.getAuthTag();

    mkdirSync(dirname(opts.outFile), { recursive: true, mode: 0o700 });
    const partial = `${opts.outFile}.partial`;
    const fd = openSync(partial, 'w', 0o600);
    try {
      const header = Buffer.concat([AGENT_BACKUP_MAGIC, salt, iv]);
      writeFileSync(fd, header);
      if (opts.simulateInterruptAfterHeader) {
        throw Error('Simulated interrupted backup write');
      }
      writeFileSync(fd, Buffer.concat([encPayload, authTag]));
    } catch (err) {
      closeSync(fd);
      rmSync(partial, { force: true });
      throw err;
    }
    closeSync(fd);
    renameSync(partial, opts.outFile);
    try {
      chmodSync(opts.outFile, 0o600);
    } catch {
      /* ignore on platforms without POSIX chmod */
    }
    return manifest;
  } finally {
    rmSync(snapDir, { recursive: true, force: true });
  }
}

/**
 * Read-only decryption & cryptographic integrity verification of a per-agent backup.
 * Enforces agentId AAD binding (rejects cross-agent archives), decompression bomb limits,
 * path safety, and every single SHA-256 entry checksum.
 */
export function verifyAgentBackup(opts: {
  file: string;
  expectedAgentId: string;
  passphrase: string;
}): { manifest: AgentBackupManifest; entries: { path: string; data: Buffer; mode: number }[] } {
  validateAgentId(opts.expectedAgentId);
  if (!existsSync(opts.file)) throw Error('Backup archive not found');
  const archiveBytes = statSync(opts.file).size;
  if (archiveBytes > MAX_NBAK_V1_ARCHIVE_BYTES) {
    throw Error(
      `Backup archive (${archiveBytes} bytes) exceeds .nbak v1 supported limit (${MAX_NBAK_V1_ARCHIVE_BYTES} bytes / 1.5 GiB) for single-buffer verification. Use bounded-memory streaming legacy recovery (verifyLegacyLargeBackup / restoreLegacyLargeBackup / convertLegacyLargeBackup) to verify, restore, or convert valid >1.5 GiB v1 archives.`,
    );
  }
  const raw = readFileSync(opts.file);
  const headerLen = AGENT_BACKUP_MAGIC.length + 16 + 12;
  if (raw.length < headerLen + 16) throw Error('Corrupted or truncated backup archive');
  if (!raw.subarray(0, AGENT_BACKUP_MAGIC.length).equals(AGENT_BACKUP_MAGIC)) {
    throw Error('Unrecognized backup archive format');
  }
  const salt = raw.subarray(AGENT_BACKUP_MAGIC.length, AGENT_BACKUP_MAGIC.length + 16);
  const iv = raw.subarray(AGENT_BACKUP_MAGIC.length + 16, headerLen);
  const authTag = raw.subarray(raw.length - 16);
  const ciphertext = raw.subarray(headerLen, raw.length - 16);

  const key = deriveKey(opts.passphrase, salt);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aadFor(opts.expectedAgentId));
  decipher.setAuthTag(authTag);

  let gzBuf: Buffer;
  try {
    gzBuf = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw Error('Backup authentication failed (wrong key, corrupted archive, or cross-agent mismatch)');
  }

  const maxOut = Math.min(bufConstants.MAX_LENGTH, Math.max(512 * 1024 * 1024, gzBuf.length * 64));
  let tarBuf: Buffer;
  try {
    tarBuf = gunzipSync(gzBuf, { maxOutputLength: maxOut });
  } catch {
    throw Error('Backup decompression failed or exceeded safety ceiling');
  }

  const allEntries = readTar(tarBuf);
  const mEntry = allEntries.find((e) => e.path === 'AGENT_BACKUP_MANIFEST.json');
  if (!mEntry) throw Error('Missing backup manifest');
  const manifest = JSON.parse(mEntry.data.toString('utf8')) as AgentBackupManifest;
  if (manifest.format !== 'noetrel-agent-backup' || manifest.version !== AGENT_BACKUP_VERSION) {
    throw Error('Unsupported agent backup manifest version');
  }
  if (manifest.agentId !== opts.expectedAgentId) {
    throw Error(`Cross-agent restore refused: archive belongs to ${manifest.agentId}, target is ${opts.expectedAgentId}`);
  }
  const { manifestDigest, ...core } = manifest;
  if (createHash('sha256').update(JSON.stringify(core)).digest('hex') !== manifestDigest) {
    throw Error('Backup manifest integrity mismatch');
  }
  verifyManifestExternalInventory(manifest);

  const entries = allEntries.filter((e) => e.path !== 'AGENT_BACKUP_MANIFEST.json');
  for (const e of entries) {
    if (!safeRelPath(e.path)) throw Error(`Unsafe path in backup archive: ${e.path}`);
    const expectedSha = manifest.sums[e.path];
    if (!expectedSha) throw Error(`Unexpected unlisted file in backup archive: ${e.path}`);
    const actualSha = createHash('sha256').update(e.data).digest('hex');
    if (actualSha !== expectedSha) throw Error(`Corrupted file checksum in backup: ${e.path}`);
  }
  return { manifest, entries };
}

/**
 * Restores an encrypted per-agent backup (full or multi-generation incremental chain) into a fresh isolated directory.
 * Refuses to restore into a non-empty directory, with a missing/mismatched base archive, or for a different agentId.
 * When `manifest.externalArchives` is present:
 * - Restoring without `externalArchiveDir`/`externalArchives` explicitly returns `completeRecovery: false`
 *   (`recoveryCompleteness: 'native-only-missing-external'`) unless `requireCompleteRecovery: true` is set (which fails closed).
 * - Supplying `externalArchiveDir`/`externalArchives` verifies EVERY external file's agent-bound `refId`, byte size,
 *   and streaming SHA-256 BEFORE materializing `targetDir`, rejecting missing, swapped, corrupted, or foreign-agent files.
 */
export function restoreAgentBackup(opts: {
  file: string;
  baseFile?: string;
  /** Optional ordered ancestor chain (oldest full -> newer incrementals) or directory to resolve baseFileName automatically. */
  chainFiles?: string[];
  archiveDir?: string;
  targetDir: string;
  expectedAgentId: string;
  passphrase: string;
  /** Optional directory containing the excluded recovery/ external files for combined recovery. */
  externalArchiveDir?: string;
  /** Optional explicit external archive file descriptors for combined recovery. */
  externalArchives?: ExternalArchiveFileInput[];
  /** Optional explicit agent binding asserted for the external archive source set. */
  externalArchiveAgentId?: string;
  /** When true, fails closed before materializing targetDir if external recovery/ files are required but omitted. */
  requireCompleteRecovery?: boolean;
}): RestoreAgentBackupResult {
  validateAgentId(opts.expectedAgentId);
  if (existsSync(opts.targetDir) && readdirSync(opts.targetDir).length > 0) {
    throw Error('Restore requires an empty or new target directory');
  }
  const latest = verifyAgentBackup({
    file: opts.file,
    expectedAgentId: opts.expectedAgentId,
    passphrase: opts.passphrase,
  });

  // Walk incremental ancestor chain from newest -> oldest full base archive.
  const layers: { manifest: AgentBackupManifest; entries: { path: string; data: Buffer; mode: number }[] }[] = [latest];
  const seenIds = new Set<string>([latest.manifest.backupId]);
  const explicitChain = opts.chainFiles ? [...opts.chainFiles] : [];
  let cur = latest.manifest;
  let stepIdx = 0;

  while (cur.kind === 'incremental') {
    let nextPath: string | undefined;
    if (explicitChain.length) {
      nextPath = explicitChain.pop();
    } else if (stepIdx === 0 && opts.baseFile) {
      nextPath = opts.baseFile;
    } else if (cur.baseFileName && opts.archiveDir) {
      if (!safeRelPath(cur.baseFileName) || cur.baseFileName.includes('/')) {
        throw Error(`Unsafe base archive reference: ${cur.baseFileName}`);
      }
      nextPath = join(opts.archiveDir, cur.baseFileName);
    } else if (cur.baseFileName) {
      nextPath = join(dirname(opts.file), cur.baseFileName);
    }
    if (!nextPath || !existsSync(nextPath)) {
      throw Error(`Incremental backup requires its verified base backup archive (${cur.baseBackupId ?? 'missing'})`);
    }
    const parent = verifyAgentBackup({
      file: nextPath,
      expectedAgentId: opts.expectedAgentId,
      passphrase: opts.passphrase,
    });
    if (parent.manifest.backupId !== cur.baseBackupId) {
      throw Error('Base backup ID does not match incremental manifest');
    }
    if (seenIds.has(parent.manifest.backupId) || layers.length > 64) {
      throw Error('Cyclic or excessively deep incremental backup chain');
    }
    seenIds.add(parent.manifest.backupId);
    layers.push(parent);
    cur = parent.manifest;
    stepIdx++;
  }

  // Reconstruct files cleanly from oldest full layer -> newest incremental layer, respecting deletedPaths and verifying every expected SHA-256.
  const fileMap = new Map<string, { data: Buffer; mode: number }>();
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    for (const del of layer.manifest.deletedPaths ?? []) {
      fileMap.delete(del);
    }
    for (const e of layer.entries) {
      fileMap.set(e.path, { data: e.data, mode: e.mode });
    }
  }
  const manifest = latest.manifest;
  // Remove anything not present in the latest manifest's authoritative `sums` map and verify EVERY expected file's SHA-256.
  for (const key of [...fileMap.keys()]) {
    if (!(key in manifest.sums)) fileMap.delete(key);
  }
  for (const [rel, expectedSha] of Object.entries(manifest.sums)) {
    const hit = fileMap.get(rel);
    if (!hit || createHash('sha256').update(hit.data).digest('hex') !== expectedSha) {
      throw Error(`Missing or mismatched file after incremental reconstruction: ${rel}`);
    }
  }

  // Verify ALL required external archives BEFORE materializing anything in targetDir!
  const extCheck = collectAndVerifyExternalSources({
    manifest,
    expectedAgentId: opts.expectedAgentId,
    ...(opts.externalArchiveDir ? { externalArchiveDir: opts.externalArchiveDir } : {}),
    ...(opts.externalArchives ? { externalArchives: opts.externalArchives } : {}),
    ...(opts.externalArchiveAgentId ? { externalArchiveAgentId: opts.externalArchiveAgentId } : {}),
    ...(opts.requireCompleteRecovery !== undefined ? { requireCompleteRecovery: opts.requireCompleteRecovery } : {}),
  });

  // Stage into a private sibling directory and verify SQLite integrity before committing targetDir.
  const targetAbs = resolve(opts.targetDir);
  const targetParent = dirname(targetAbs);
  const targetPreExisted = existsSync(targetAbs);
  mkdirSync(targetParent, { recursive: true, mode: 0o700 });
  const stageDir = mkdtempSync(join(targetParent, `.noetrel-restore-stage-`));
  try {
    for (const [rel, item] of fileMap.entries()) {
      const dest = join(stageDir, ...rel.split('/'));
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      writeFileSync(dest, item.data, { mode: item.mode || 0o600 });
    }
    for (const extFile of extCheck.filesToCopy) {
      const dest = join(stageDir, ...extFile.relPath.split('/'));
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      copyFileSync(extFile.srcFile, dest);
      try {
        chmodSync(dest, 0o600);
      } catch {
        /* ignore on platforms without POSIX chmod */
      }
    }

    const dbCheck = inspectRestoredSqlite(stageDir, opts.expectedAgentId, manifest);

    if (targetPreExisted) {
      rmSync(targetAbs, { recursive: true, force: true, maxRetries: 5 });
    }
    renameWithRetry(stageDir, targetAbs);

    return {
      manifest,
      restoredFiles: fileMap.size,
      restoredExternalFiles: extCheck.filesToCopy.length,
      sqliteIntegrityOk: dbCheck.sqliteIntegrityOk,
      restoredCandidateInactive: dbCheck.restoredCandidateInactive,
      chainLength: layers.length,
      completeRecovery: extCheck.completeRecovery,
      recoveryCompleteness: extCheck.recoveryCompleteness,
      externalArchiveReport: extCheck.externalArchiveReport,
    };
  } catch (err) {
    rmSync(stageDir, { recursive: true, force: true, maxRetries: 5 });
    throw err;
  }
}

/**
 * Combined recovery entry point: restores the native `.nbak` (and full incremental chain) PLUS every required
 * external `recovery/` file into a fresh directory. Always fails closed (before materializing `targetDir`)
 * if any required external archive is missing, swapped, corrupted, unexpected, or belongs to another agent.
 */
export function restoreCombinedAgentBackup(opts: {
  file: string;
  baseFile?: string;
  chainFiles?: string[];
  archiveDir?: string;
  targetDir: string;
  expectedAgentId: string;
  passphrase: string;
  externalArchiveDir?: string;
  externalArchives?: ExternalArchiveFileInput[];
  externalArchiveAgentId?: string;
}): RestoreAgentBackupResult {
  return restoreAgentBackup({
    ...opts,
    requireCompleteRecovery: true,
  });
}

// ---- Bounded-memory streaming legacy v1 recovery & conversion (>1.5 GiB safe) ---------------------

interface NbakV1Header {
  archiveBytes: number;
  salt: Buffer;
  iv: Buffer;
  authTag: Buffer;
  ciphertextStart: number;
  ciphertextEndInclusive: number;
}

function parseNbakV1HeaderAndTag(file: string): NbakV1Header {
  if (!existsSync(file)) throw Error('Backup archive not found');
  const archiveBytes = statSync(file).size;
  const headerLen = AGENT_BACKUP_MAGIC.length + 16 + 12; // 44 bytes
  if (archiveBytes < headerLen + 16 + 1) {
    throw Error('Corrupted or truncated backup archive');
  }
  const head = Buffer.alloc(headerLen);
  const authTag = Buffer.alloc(16);
  const fd = openSync(file, 'r');
  try {
    if (readSync(fd, head, 0, headerLen, 0) !== headerLen) {
      throw Error('Corrupted or truncated backup archive header');
    }
    if (readSync(fd, authTag, 0, 16, archiveBytes - 16) !== 16) {
      throw Error('Corrupted or truncated backup archive auth tag');
    }
  } finally {
    closeSync(fd);
  }
  if (!head.subarray(0, AGENT_BACKUP_MAGIC.length).equals(AGENT_BACKUP_MAGIC)) {
    throw Error('Unrecognized backup archive format');
  }
  const salt = Buffer.from(head.subarray(AGENT_BACKUP_MAGIC.length, AGENT_BACKUP_MAGIC.length + 16));
  const iv = Buffer.from(head.subarray(AGENT_BACKUP_MAGIC.length + 16, headerLen));
  return {
    archiveBytes,
    salt,
    iv,
    authTag,
    ciphertextStart: headerLen,
    ciphertextEndInclusive: archiveBytes - 17,
  };
}

function parseTarOctalOrBase256(field: Buffer): number {
  if (field.length > 0 && (field[0] & 0x80) !== 0) {
    let val = 0n;
    for (let i = 1; i < field.length; i++) {
      val = (val << 8n) | BigInt(field[i]);
    }
    const n = Number(val);
    if (!Number.isSafeInteger(n) || n < 0) throw Error('Tar entry size exceeds safe integer range');
    return n;
  }
  const s = field.toString('ascii').replace(/\0.*$/s, '').trim();
  if (!s) return 0;
  if (!/^[0-7]+$/.test(s)) throw Error(`Invalid octal field in tar header: ${s}`);
  return Number.parseInt(s, 8);
}

function verifyTarHeaderChecksum(h: Buffer): void {
  const stored = parseTarOctalOrBase256(h.subarray(148, 156));
  let sum = 0;
  for (let i = 0; i < 512; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : h[i];
  }
  if (sum !== stored) throw Error('Corrupted tar header checksum in backup archive');
}

function parsePaxRecords(buf: Buffer): { path?: string; size?: number } {
  const txt = buf.toString('utf8');
  let pos = 0;
  let pathVal: string | undefined;
  let sizeVal: number | undefined;
  while (pos < txt.length) {
    const sp = txt.indexOf(' ', pos);
    if (sp < 0) break;
    const len = Number.parseInt(txt.slice(pos, sp), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const byteSlice = Buffer.from(txt.slice(pos), 'utf8').subarray(0, len).toString('utf8');
    const eq = byteSlice.indexOf('=');
    if (eq > 0) {
      const k = byteSlice.slice(byteSlice.indexOf(' ') + 1, eq);
      const v = byteSlice.slice(eq + 1).replace(/\n$/, '');
      if (k === 'path') pathVal = v;
      else if (k === 'size') {
        const parsed = Number.parseInt(v, 10);
        if (Number.isSafeInteger(parsed) && parsed >= 0) sizeVal = parsed;
      }
    }
    pos += byteSlice.length;
  }
  return { ...(pathVal !== undefined ? { path: pathVal } : {}), ...(sizeVal !== undefined ? { size: sizeVal } : {}) };
}

function writeAllSync(fd: number, chunk: Buffer): void {
  let offset = 0;
  while (offset < chunk.length) {
    const written = writeSync(fd, chunk, offset, chunk.length - offset);
    if (written <= 0) throw Error('Short write while staging restored backup file');
    offset += written;
  }
}

interface StreamedTarFileRecord {
  fullPath: string;
  sha256: string;
  sizeBytes: number;
  mode: number;
}

class StreamingTarExtractor extends Writable {
  private readonly extractDir: string;
  private readonly maxExtractedBytes: number;
  private state: 'header' | 'pax' | 'manifest' | 'file' | 'skip' | 'pad' = 'header';
  private readonly headerBuf = Buffer.alloc(512);
  private headerPos = 0;
  private sawEof = false;
  private pendingPaxPath?: string;
  private pendingPaxSize?: number;
  private paxBuf: Buffer | null = null;
  private paxPos = 0;
  private manifestChunks: Buffer[] = [];
  private remaining = 0;
  private padRemaining = 0;
  private curFd: number | null = null;
  private curHash: ReturnType<typeof createHash> | null = null;
  private curPath = '';
  private curFull = '';
  private curMode = 0o600;
  private curSize = 0;
  private readonly seenPaths = new Set<string>();
  public manifestBuf: Buffer | null = null;
  public readonly extractedFiles = new Map<string, StreamedTarFileRecord>();
  public totalExtractedBytes = 0;
  public peakRssBytes = process.memoryUsage().rss;

  constructor(extractDir: string, maxExtractedBytes: number) {
    super({ highWaterMark: 256 * 1024 });
    this.extractDir = extractDir;
    this.maxExtractedBytes = maxExtractedBytes;
  }

  private sampleRss(): void {
    const rss = process.memoryUsage().rss;
    if (rss > this.peakRssBytes) this.peakRssBytes = rss;
  }

  private closeCurrentFd(): void {
    if (this.curFd !== null) {
      try {
        closeSync(this.curFd);
      } finally {
        this.curFd = null;
      }
    }
  }

  private handleHeader(h: Buffer): void {
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (h[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) {
      if (this.pendingPaxPath !== undefined || this.pendingPaxSize !== undefined) {
        throw Error('Corrupted tar archive: orphaned PAX header before EOF');
      }
      this.sawEof = true;
      return;
    }
    if (this.sawEof) {
      throw Error('Corrupted tar archive: unexpected entry after EOF');
    }
    verifyTarHeaderChecksum(h);
    const str = (a: number, l: number) => h.subarray(a, a + l).toString('utf8').replace(/\0.*$/s, '');
    const rawSize = parseTarOctalOrBase256(h.subarray(124, 136));
    const size = this.pendingPaxSize ?? rawSize;
    const mode = parseTarOctalOrBase256(h.subarray(100, 108)) & 0o777;
    const type = str(156, 1) || '0';
    const prefix = str(345, 155);
    const name = this.pendingPaxPath ?? (prefix ? `${prefix}/${str(0, 100)}` : str(0, 100));
    this.pendingPaxPath = undefined;
    this.pendingPaxSize = undefined;
    this.padRemaining = (512 - (size % 512)) % 512;

    if (type === 'x') {
      if (size > 64 * 1024) throw Error('PAX header exceeds safety limit');
      if (size === 0) {
        this.state = 'header';
        return;
      }
      this.paxBuf = Buffer.alloc(size);
      this.paxPos = 0;
      this.state = 'pax';
      return;
    }

    if (type === '5') {
      const cleaned = name.replace(/\/+$/, '');
      if (cleaned && !safeRelPath(cleaned)) throw Error(`Unsafe directory path in backup archive: ${name}`);
      if (size > 0) {
        this.remaining = size;
        this.state = 'skip';
      } else {
        this.state = 'header';
      }
      return;
    }

    if (type !== '0' && type !== '\0') {
      throw Error(`Unsupported or unsafe tar entry type '${type}' in backup archive`);
    }

    if (name !== 'AGENT_BACKUP_MANIFEST.json' && !safeRelPath(name)) {
      throw Error(`Unsafe path in backup archive: ${name}`);
    }
    if (this.seenPaths.has(name)) {
      throw Error(`Duplicate entry path in backup archive: ${name}`);
    }
    this.seenPaths.add(name);

    this.totalExtractedBytes += size;
    if (this.totalExtractedBytes > this.maxExtractedBytes) {
      throw Error('Backup decompression exceeded safety ceiling');
    }

    if (name === 'AGENT_BACKUP_MANIFEST.json') {
      if (size > 64 * 1024 * 1024) throw Error('Backup manifest exceeds safety limit');
      this.manifestChunks = [];
      this.remaining = size;
      if (size === 0) {
        this.manifestBuf = Buffer.alloc(0);
        this.state = 'header';
      } else {
        this.state = 'manifest';
      }
      return;
    }

    const dest = join(this.extractDir, ...name.split('/'));
    mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
    this.curFd = openSync(dest, 'wx', mode || 0o600);
    this.curHash = createHash('sha256');
    this.curPath = name;
    this.curFull = dest;
    this.curMode = mode || 0o600;
    this.curSize = size;
    this.remaining = size;
    if (size === 0) {
      this.closeCurrentFd();
      this.extractedFiles.set(this.curPath, {
        fullPath: this.curFull,
        sha256: this.curHash.digest('hex'),
        sizeBytes: 0,
        mode: this.curMode,
      });
      this.curHash = null;
      this.state = 'header';
    } else {
      this.state = 'file';
    }
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    try {
      this.sampleRss();
      let off = 0;
      while (off < chunk.length) {
        if (this.state === 'header') {
          const take = Math.min(chunk.length - off, 512 - this.headerPos);
          chunk.copy(this.headerBuf, this.headerPos, off, off + take);
          this.headerPos += take;
          off += take;
          if (this.headerPos === 512) {
            this.headerPos = 0;
            this.handleHeader(this.headerBuf);
          }
        } else if (this.state === 'pax') {
          const buf = this.paxBuf!;
          const take = Math.min(chunk.length - off, buf.length - this.paxPos);
          chunk.copy(buf, this.paxPos, off, off + take);
          this.paxPos += take;
          off += take;
          if (this.paxPos === buf.length) {
            const parsed = parsePaxRecords(buf);
            this.pendingPaxPath = parsed.path;
            this.pendingPaxSize = parsed.size;
            this.paxBuf = null;
            this.state = this.padRemaining > 0 ? 'pad' : 'header';
          }
        } else if (this.state === 'manifest') {
          const take = Math.min(chunk.length - off, this.remaining);
          this.manifestChunks.push(Buffer.from(chunk.subarray(off, off + take)));
          this.remaining -= take;
          off += take;
          if (this.remaining === 0) {
            this.manifestBuf = Buffer.concat(this.manifestChunks);
            this.manifestChunks = [];
            this.state = this.padRemaining > 0 ? 'pad' : 'header';
          }
        } else if (this.state === 'file') {
          const take = Math.min(chunk.length - off, this.remaining);
          const slice = chunk.subarray(off, off + take);
          writeAllSync(this.curFd!, slice);
          this.curHash!.update(slice);
          this.remaining -= take;
          off += take;
          if (this.remaining === 0) {
            this.closeCurrentFd();
            this.extractedFiles.set(this.curPath, {
              fullPath: this.curFull,
              sha256: this.curHash!.digest('hex'),
              sizeBytes: this.curSize,
              mode: this.curMode,
            });
            this.curHash = null;
            this.state = this.padRemaining > 0 ? 'pad' : 'header';
          }
        } else if (this.state === 'skip') {
          const take = Math.min(chunk.length - off, this.remaining);
          this.remaining -= take;
          off += take;
          if (this.remaining === 0) {
            this.state = this.padRemaining > 0 ? 'pad' : 'header';
          }
        } else if (this.state === 'pad') {
          const take = Math.min(chunk.length - off, this.padRemaining);
          this.padRemaining -= take;
          off += take;
          if (this.padRemaining === 0) {
            this.state = 'header';
          }
        }
      }
      callback();
    } catch (err) {
      this.closeCurrentFd();
      callback(err as Error);
    }
  }

  override _final(callback: (error?: Error | null) => void): void {
    try {
      this.sampleRss();
      if (this.curFd !== null) {
        this.closeCurrentFd();
        callback(Error('Backup file is truncated mid-entry'));
        return;
      }
      if (this.state !== 'header' || this.headerPos !== 0 || this.pendingPaxPath !== undefined) {
        callback(Error('Backup file is truncated'));
        return;
      }
      callback();
    } catch (err) {
      this.closeCurrentFd();
      callback(err as Error);
    }
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    this.closeCurrentFd();
    callback(error);
  }
}

function existingAncestorDir(dir: string): string {
  let cur = resolve(dir);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cur;
}

function probeFreeBytes(dir: string, probe?: (d: string) => number): number {
  const existing = existingAncestorDir(dir);
  if (probe) return probe(existing);
  try {
    const st = statfsSync(existing);
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return -1;
  }
}

function checkRestoreSpace(opts: {
  requiredBytes: number;
  targetDir: string;
  stagingDir?: string;
  safetyMarginMiB?: number;
  availableBytesProbe?: (dir: string) => number;
  tempAvailableBytesProbe?: (dir: string) => number;
}): void {
  const margin = Math.max(16, opts.safetyMarginMiB ?? 128) * 1024 * 1024;
  const need = opts.requiredBytes + margin;
  const destAvail = probeFreeBytes(dirname(resolve(opts.targetDir)), opts.availableBytesProbe);
  if (destAvail >= 0 && destAvail < need) {
    throw Error(`Insufficient disk capacity on destination for restore: need ${need} bytes, available ${destAvail} bytes`);
  }
  if (opts.stagingDir || opts.tempAvailableBytesProbe) {
    const tempTarget = opts.stagingDir ?? tmpdir();
    const tempAvail = probeFreeBytes(tempTarget, opts.tempAvailableBytesProbe ?? opts.availableBytesProbe);
    if (tempAvail >= 0 && tempAvail < need) {
      throw Error(`Insufficient disk capacity on temporary filesystem for restore: need ${need} bytes, available ${tempAvail} bytes`);
    }
  }
}

async function streamVerifyAndExtractLayer(opts: {
  file: string;
  expectedAgentId: string;
  passphrase: string;
  extractDir: string;
  maxExtractedBytes?: number;
}): Promise<{
  manifest: AgentBackupManifest;
  extractedFiles: Map<string, StreamedTarFileRecord>;
  archiveBytes: number;
  extractedBytes: number;
  peakRssBytes: number;
}> {
  validateAgentId(opts.expectedAgentId);
  const parsed = parseNbakV1HeaderAndTag(opts.file);
  const key = deriveKey(opts.passphrase, parsed.salt);
  const decipher = createDecipheriv('aes-256-gcm', key, parsed.iv);
  decipher.setAAD(aadFor(opts.expectedAgentId));
  decipher.setAuthTag(parsed.authTag);

  const maxOut = opts.maxExtractedBytes ?? Math.max(8 * 1024 * 1024 * 1024, parsed.archiveBytes * 64);
  mkdirSync(opts.extractDir, { recursive: true, mode: 0o700 });
  const extractor = new StreamingTarExtractor(opts.extractDir, maxOut);
  const readStream = createReadStream(opts.file, {
    start: parsed.ciphertextStart,
    end: parsed.ciphertextEndInclusive,
    highWaterMark: 1024 * 1024,
  });
  const gunzip = createGunzip({ chunkSize: 256 * 1024 });

  try {
    // pipeline() does NOT resolve until decipher.final() authenticates authTag AND gunzip verifies CRC32/ISIZE!
    await pipeline(readStream, decipher, gunzip, extractor);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (
      /unable to authenticate|auth|incorrect header check|invalid block type|invalid distance|invalid stored block|too many length|unexpected end|zlib/i.test(
        msg,
      )
    ) {
      throw Error(`Backup authentication or stream integrity failed (wrong key, modified archive, or cross-agent mismatch): ${msg}`);
    }
    throw err;
  }

  if (!extractor.manifestBuf) throw Error('Missing backup manifest');
  const manifest = JSON.parse(extractor.manifestBuf.toString('utf8')) as AgentBackupManifest;
  if (manifest.format !== 'noetrel-agent-backup' || manifest.version !== AGENT_BACKUP_VERSION) {
    throw Error('Unsupported agent backup manifest version');
  }
  if (manifest.agentId !== opts.expectedAgentId) {
    throw Error(`Cross-agent restore refused: archive belongs to ${manifest.agentId}, target is ${opts.expectedAgentId}`);
  }
  const { manifestDigest, ...core } = manifest;
  if (createHash('sha256').update(JSON.stringify(core)).digest('hex') !== manifestDigest) {
    throw Error('Backup manifest integrity mismatch');
  }
  verifyManifestExternalInventory(manifest);

  for (const [rel, rec] of extractor.extractedFiles.entries()) {
    const expectedSha = manifest.sums[rel];
    if (!expectedSha) throw Error(`Unexpected unlisted file in backup archive: ${rel}`);
    if (rec.sha256 !== expectedSha) throw Error(`Corrupted file checksum in backup: ${rel}`);
  }

  // Ensure every non-unchanged file declared in manifest.sums was actually present in this layer.
  const unchanged = manifest.unchangedRefs ?? {};
  for (const rel of Object.keys(manifest.sums)) {
    if (!(rel in unchanged) && !extractor.extractedFiles.has(rel)) {
      throw Error(`Missing expected file in backup archive layer: ${rel}`);
    }
  }

  return {
    manifest,
    extractedFiles: extractor.extractedFiles,
    archiveBytes: parsed.archiveBytes,
    extractedBytes: extractor.totalExtractedBytes,
    peakRssBytes: Math.max(extractor.peakRssBytes, process.memoryUsage().rss),
  };
}

/**
 * Bounded-memory authenticated verification for valid `.nbak` v1 archives of any size (including legacy >1.5 GiB archives).
 * Streams AES-256-GCM decryption, gzip decompression, and tar checksum verification into a disposable private staging
 * directory and deletes staging before returning. Source archive is strictly read-only.
 */
export async function verifyLegacyLargeBackup(opts: {
  file: string;
  expectedAgentId: string;
  passphrase: string;
  stagingParentDir?: string;
  safetyMarginMiB?: number;
  availableBytesProbe?: (dir: string) => number;
  tempAvailableBytesProbe?: (dir: string) => number;
}): Promise<{
  ok: true;
  manifest: AgentBackupManifest;
  archiveBytes: number;
  extractedFiles: number;
  extractedBytes: number;
  peakRssBytes: number;
}> {
  validateAgentId(opts.expectedAgentId);
  const parsed = parseNbakV1HeaderAndTag(opts.file);
  const stageParent = opts.stagingParentDir ? resolve(opts.stagingParentDir) : tmpdir();
  checkRestoreSpace({
    requiredBytes: Math.ceil(parsed.archiveBytes * 1.15),
    targetDir: join(stageParent, 'verify-probe'),
    stagingDir: stageParent,
    ...(opts.safetyMarginMiB !== undefined ? { safetyMarginMiB: opts.safetyMarginMiB } : {}),
    ...(opts.availableBytesProbe ? { availableBytesProbe: opts.availableBytesProbe } : {}),
    ...(opts.tempAvailableBytesProbe ? { tempAvailableBytesProbe: opts.tempAvailableBytesProbe } : {}),
  });
  const stageRoot = mkdtempSync(join(stageParent, `.noetrel-legacy-verify-`));
  try {
    const res = await streamVerifyAndExtractLayer({
      file: opts.file,
      expectedAgentId: opts.expectedAgentId,
      passphrase: opts.passphrase,
      extractDir: join(stageRoot, 'layer'),
    });
    return {
      ok: true,
      manifest: res.manifest,
      archiveBytes: res.archiveBytes,
      extractedFiles: res.extractedFiles.size,
      extractedBytes: res.extractedBytes,
      peakRssBytes: res.peakRssBytes,
    };
  } finally {
    rmSync(stageRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

export interface RestoreLegacyLargeBackupResult extends RestoreAgentBackupResult {
  archiveBytes: number;
  peakRssBytes: number;
}

/**
 * Bounded-memory authenticated restoration for valid `.nbak` v1 full or incremental chains of any size
 * (including valid >1.5 GiB v1 archives created by prior builds).
 *
 * Security invariants:
 * - Authenticates AES-256-GCM authTag, AAD (bound to expectedAgentId), gzip integrity, manifest digest,
 *   every per-file SHA-256, incremental chain parent linkage, SQLite integrity/foreign keys/counts,
 *   and inactive candidate lease state strictly inside a private temporary staging directory BEFORE
 *   creating or materializing `targetDir`.
 * - Checks free disk headroom BEFORE staging and BEFORE committing.
 * - Preserves all original `.nbak` archives strictly read-only.
 * - On any error (wrong passphrase, modified byte, wrong agent, missing parent, insufficient free space),
 *   cleans up staging and leaves `targetDir` unmaterialized.
 */
export async function restoreLegacyLargeBackup(opts: {
  file: string;
  baseFile?: string;
  chainFiles?: string[];
  archiveDir?: string;
  targetDir: string;
  expectedAgentId: string;
  passphrase: string;
  externalArchiveDir?: string;
  externalArchives?: ExternalArchiveFileInput[];
  externalArchiveAgentId?: string;
  requireCompleteRecovery?: boolean;
  /** Default true: refuses to materialize a restored candidate whose migration_lease is cutover-active. */
  requireInactiveCandidate?: boolean;
  safetyMarginMiB?: number;
  availableBytesProbe?: (dir: string) => number;
  tempAvailableBytesProbe?: (dir: string) => number;
}): Promise<RestoreLegacyLargeBackupResult> {
  validateAgentId(opts.expectedAgentId);
  const targetAbs = resolve(opts.targetDir);
  if (existsSync(targetAbs) && readdirSync(targetAbs).length > 0) {
    throw Error('Restore requires an empty or new target directory');
  }
  const latestHeader = parseNbakV1HeaderAndTag(opts.file);
  let knownChainArchiveBytes = latestHeader.archiveBytes;
  if (opts.baseFile && existsSync(opts.baseFile)) {
    knownChainArchiveBytes += statSync(opts.baseFile).size;
  }
  if (opts.chainFiles) {
    for (const cf of opts.chainFiles) {
      if (existsSync(cf)) knownChainArchiveBytes += statSync(cf).size;
    }
  }

  // Preflight free-space check BEFORE creating targetDir or writing any staged bytes!
  checkRestoreSpace({
    requiredBytes: Math.ceil(knownChainArchiveBytes * 1.15),
    targetDir: targetAbs,
    ...(opts.safetyMarginMiB !== undefined ? { safetyMarginMiB: opts.safetyMarginMiB } : {}),
    ...(opts.availableBytesProbe ? { availableBytesProbe: opts.availableBytesProbe } : {}),
    ...(opts.tempAvailableBytesProbe ? { tempAvailableBytesProbe: opts.tempAvailableBytesProbe } : {}),
  });

  const targetPreExisted = existsSync(targetAbs);
  const stageParent = existingAncestorDir(dirname(targetAbs));
  const stageRoot = mkdtempSync(join(stageParent, `.noetrel-legacy-stage-`));
  let peakRssBytes = process.memoryUsage().rss;

  try {
    const latest = await streamVerifyAndExtractLayer({
      file: opts.file,
      expectedAgentId: opts.expectedAgentId,
      passphrase: opts.passphrase,
      extractDir: join(stageRoot, 'layer-0'),
    });
    peakRssBytes = Math.max(peakRssBytes, latest.peakRssBytes);

    // Verify space against authoritative uncompressed manifest.totalSourceBytes too.
    checkRestoreSpace({
      requiredBytes: Math.max(latest.manifest.totalSourceBytes, knownChainArchiveBytes),
      targetDir: targetAbs,
      ...(opts.safetyMarginMiB !== undefined ? { safetyMarginMiB: opts.safetyMarginMiB } : {}),
      ...(opts.availableBytesProbe ? { availableBytesProbe: opts.availableBytesProbe } : {}),
      ...(opts.tempAvailableBytesProbe ? { tempAvailableBytesProbe: opts.tempAvailableBytesProbe } : {}),
    });

    // Walk incremental ancestor chain from newest -> oldest full base archive.
    const layers = [latest];
    const seenIds = new Set<string>([latest.manifest.backupId]);
    const explicitChain = opts.chainFiles ? [...opts.chainFiles] : [];
    let cur = latest.manifest;
    let stepIdx = 0;

    while (cur.kind === 'incremental') {
      let nextPath: string | undefined;
      if (explicitChain.length) {
        nextPath = explicitChain.pop();
      } else if (stepIdx === 0 && opts.baseFile) {
        nextPath = opts.baseFile;
      } else if (cur.baseFileName && opts.archiveDir) {
        if (!safeRelPath(cur.baseFileName) || cur.baseFileName.includes('/')) {
          throw Error(`Unsafe base archive reference: ${cur.baseFileName}`);
        }
        nextPath = join(opts.archiveDir, cur.baseFileName);
      } else if (cur.baseFileName) {
        nextPath = join(dirname(opts.file), cur.baseFileName);
      }
      if (!nextPath || !existsSync(nextPath)) {
        throw Error(`Incremental backup requires its verified base backup archive (${cur.baseBackupId ?? 'missing'})`);
      }
      const parentBytes = statSync(nextPath).size;
      checkRestoreSpace({
        requiredBytes: Math.max(latest.manifest.totalSourceBytes, Math.ceil(parentBytes * 1.15)),
        targetDir: targetAbs,
        ...(opts.safetyMarginMiB !== undefined ? { safetyMarginMiB: opts.safetyMarginMiB } : {}),
        ...(opts.availableBytesProbe ? { availableBytesProbe: opts.availableBytesProbe } : {}),
        ...(opts.tempAvailableBytesProbe ? { tempAvailableBytesProbe: opts.tempAvailableBytesProbe } : {}),
      });
      const parent = await streamVerifyAndExtractLayer({
        file: nextPath,
        expectedAgentId: opts.expectedAgentId,
        passphrase: opts.passphrase,
        extractDir: join(stageRoot, `layer-${layers.length}`),
      });
      peakRssBytes = Math.max(peakRssBytes, parent.peakRssBytes);
      if (parent.manifest.backupId !== cur.baseBackupId) {
        throw Error('Base backup ID does not match incremental manifest');
      }
      if (seenIds.has(parent.manifest.backupId) || layers.length > 64) {
        throw Error('Cyclic or excessively deep incremental backup chain');
      }
      seenIds.add(parent.manifest.backupId);
      layers.push(parent);
      cur = parent.manifest;
      stepIdx++;
    }

    // Assemble oldest full layer -> newest incremental layer via O(1) same-FS renameSync.
    const assembledDir = join(stageRoot, 'assembled');
    mkdirSync(assembledDir, { recursive: true, mode: 0o700 });
    const assembledMeta = new Map<string, { dest: string; sha256: string; sizeBytes: number }>();

    for (let i = layers.length - 1; i >= 0; i--) {
      const layer = layers[i];
      for (const del of layer.manifest.deletedPaths ?? []) {
        const existing = assembledMeta.get(del);
        if (existing) {
          rmSync(existing.dest, { force: true });
          assembledMeta.delete(del);
        }
      }
      for (const [rel, rec] of layer.extractedFiles.entries()) {
        const dest = join(assembledDir, ...rel.split('/'));
        mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
        if (existsSync(dest)) rmSync(dest, { force: true });
        renameSync(rec.fullPath, dest);
        assembledMeta.set(rel, { dest, sha256: rec.sha256, sizeBytes: rec.sizeBytes });
      }
    }

    const manifest = latest.manifest;
    for (const [rel, meta] of [...assembledMeta.entries()]) {
      if (!(rel in manifest.sums)) {
        rmSync(meta.dest, { force: true });
        assembledMeta.delete(rel);
      }
    }
    for (const [rel, expectedSha] of Object.entries(manifest.sums)) {
      const hit = assembledMeta.get(rel);
      if (!hit || !existsSync(hit.dest) || hit.sha256 !== expectedSha) {
        throw Error(`Missing or mismatched file after incremental reconstruction: ${rel}`);
      }
    }

    // Verify SQLite integrity, foreign keys, table counts, and inactive candidate lease BEFORE exposing targetDir!
    const dbCheck = inspectRestoredSqlite(assembledDir, opts.expectedAgentId, manifest);
    if ((opts.requireInactiveCandidate ?? true) && !dbCheck.restoredCandidateInactive) {
      throw Error('Restored candidate database must start inactive (found cutover-active or candidate lease holder)');
    }

    // Verify and stage external recovery/ files if applicable BEFORE exposing targetDir!
    const extCheck = collectAndVerifyExternalSources({
      manifest,
      expectedAgentId: opts.expectedAgentId,
      ...(opts.externalArchiveDir ? { externalArchiveDir: opts.externalArchiveDir } : {}),
      ...(opts.externalArchives ? { externalArchives: opts.externalArchives } : {}),
      ...(opts.externalArchiveAgentId ? { externalArchiveAgentId: opts.externalArchiveAgentId } : {}),
      ...(opts.requireCompleteRecovery !== undefined ? { requireCompleteRecovery: opts.requireCompleteRecovery } : {}),
    });

    for (const extFile of extCheck.filesToCopy) {
      const dest = join(assembledDir, ...extFile.relPath.split('/'));
      mkdirSync(dirname(dest), { recursive: true, mode: 0o700 });
      copyFileSync(extFile.srcFile, dest);
      try {
        chmodSync(dest, 0o600);
      } catch {
        /* ignore on platforms without POSIX chmod */
      }
    }

    peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss);

    // Atomic commit into targetDir ONLY after 100% authentication, chain, SQLite, inactive, and external checks pass!
    mkdirSync(dirname(targetAbs), { recursive: true, mode: 0o700 });
    if (targetPreExisted) {
      rmSync(targetAbs, { recursive: true, force: true, maxRetries: 5 });
    }
    renameWithRetry(assembledDir, targetAbs);

    return {
      manifest,
      restoredFiles: assembledMeta.size,
      restoredExternalFiles: extCheck.filesToCopy.length,
      sqliteIntegrityOk: dbCheck.sqliteIntegrityOk,
      restoredCandidateInactive: dbCheck.restoredCandidateInactive,
      chainLength: layers.length,
      completeRecovery: extCheck.completeRecovery,
      recoveryCompleteness: extCheck.recoveryCompleteness,
      externalArchiveReport: extCheck.externalArchiveReport,
      archiveBytes: latest.archiveBytes,
      peakRssBytes,
    };
  } finally {
    rmSync(stageRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

/**
 * Bounded-memory conversion of a valid legacy `.nbak` v1 archive (including >1.5 GiB archives) into the
 * separated native `.nbak` (<=1.5 GiB) + verified external `recovery/` archive set format.
 * Preserves all original source `.nbak` archives strictly read-only.
 */
export async function convertLegacyLargeBackup(opts: {
  file: string;
  baseFile?: string;
  chainFiles?: string[];
  archiveDir?: string;
  outBackupFile: string;
  outExternalDir: string;
  expectedAgentId: string;
  passphrase: string;
  newPassphrase?: string;
  saraVersion?: string;
  /** Optional relative paths (outside recovery/) to move into recovery/ during conversion so the native .nbak stays <=1.5 GiB. */
  separateRelPaths?: string[];
  safetyMarginMiB?: number;
  availableBytesProbe?: (dir: string) => number;
  tempAvailableBytesProbe?: (dir: string) => number;
}): Promise<{
  ok: true;
  manifest: AgentBackupManifest;
  externalInventory: ExternalArchiveInventory | null;
  separatedFileCount: number;
  verifiedCombinedRestore: RestoreAgentBackupResult;
  peakRssBytes: number;
}> {
  validateAgentId(opts.expectedAgentId);
  const outBakAbs = resolve(opts.outBackupFile);
  const outExtAbs = resolve(opts.outExternalDir);
  if (existsSync(outExtAbs) && readdirSync(outExtAbs).length > 0) {
    throw Error('Conversion requires an empty or new outExternalDir');
  }

  const stageParent = existingAncestorDir(dirname(outBakAbs));
  const workRoot = mkdtempSync(join(stageParent, `.noetrel-legacy-convert-`));
  try {
    const restoredDir = join(workRoot, 'restored');
    const restored = await restoreLegacyLargeBackup({
      file: opts.file,
      ...(opts.baseFile ? { baseFile: opts.baseFile } : {}),
      ...(opts.chainFiles ? { chainFiles: opts.chainFiles } : {}),
      ...(opts.archiveDir ? { archiveDir: opts.archiveDir } : {}),
      targetDir: restoredDir,
      expectedAgentId: opts.expectedAgentId,
      passphrase: opts.passphrase,
      ...(opts.safetyMarginMiB !== undefined ? { safetyMarginMiB: opts.safetyMarginMiB } : {}),
      ...(opts.availableBytesProbe ? { availableBytesProbe: opts.availableBytesProbe } : {}),
      ...(opts.tempAvailableBytesProbe ? { tempAvailableBytesProbe: opts.tempAvailableBytesProbe } : {}),
    });

    // Move any requested large static files into restoredDir/recovery/ so they become tracked external archives.
    for (const rel of opts.separateRelPaths ?? []) {
      const norm = posix.normalize(rel.replaceAll('\\', '/'));
      if (!safeRelPath(norm) || norm.startsWith('recovery/') || norm === 'sara.db') {
        throw Error(`Cannot separate path '${rel}' into recovery/`);
      }
      const src = join(restoredDir, ...norm.split('/'));
      if (!existsSync(src)) throw Error(`Requested separation path not found in restored backup: ${rel}`);
      const dst = join(restoredDir, 'recovery', ...norm.split('/'));
      mkdirSync(dirname(dst), { recursive: true, mode: 0o700 });
      renameSync(src, dst);
    }

    const newPass = opts.newPassphrase ?? opts.passphrase;
    const newManifest = createAgentBackup({
      agentId: opts.expectedAgentId,
      agentDir: restoredDir,
      outFile: outBakAbs,
      passphrase: newPass,
      saraVersion: opts.saraVersion ?? restored.manifest.saraVersion,
      includeCredentials: restored.manifest.includesCredentials,
      ...(opts.safetyMarginMiB !== undefined ? { safetyMarginMiB: opts.safetyMarginMiB } : {}),
      ...(opts.availableBytesProbe ? { availableBytesProbe: opts.availableBytesProbe } : {}),
      ...(opts.tempAvailableBytesProbe ? { tempAvailableBytesProbe: opts.tempAvailableBytesProbe } : {}),
    });

    // Move recovery/ files out into outExternalDir cleanly with agent-bound sidecar.
    const restoredRecovery = join(restoredDir, 'recovery');
    if (newManifest.externalArchives && existsSync(restoredRecovery)) {
      mkdirSync(dirname(outExtAbs), { recursive: true, mode: 0o700 });
      if (existsSync(outExtAbs)) rmSync(outExtAbs, { recursive: true, force: true, maxRetries: 5 });
      renameWithRetry(restoredRecovery, outExtAbs);
      writeExternalArchiveSidecar(outExtAbs, newManifest.externalArchives);
    }

    // Independent combined restore drill on the newly converted separated backup before claiming success!
    const drillDir = join(workRoot, 'verify-combined');
    const verifiedCombinedRestore = restoreCombinedAgentBackup({
      file: outBakAbs,
      targetDir: drillDir,
      expectedAgentId: opts.expectedAgentId,
      passphrase: newPass,
      ...(newManifest.externalArchives ? { externalArchiveDir: outExtAbs } : {}),
    });

    return {
      ok: true,
      manifest: newManifest,
      externalInventory: newManifest.externalArchives ?? null,
      separatedFileCount: newManifest.externalArchives?.count ?? 0,
      verifiedCombinedRestore,
      peakRssBytes: Math.max(restored.peakRssBytes, process.memoryUsage().rss),
    };
  } finally {
    rmSync(workRoot, { recursive: true, force: true, maxRetries: 5 });
  }
}

/** Independent restore drill into a disposable temporary directory (cleans up automatically). */
export function verifyAgentBackupRestore(opts: {
  file: string;
  baseFile?: string;
  chainFiles?: string[];
  archiveDir?: string;
  expectedAgentId: string;
  passphrase: string;
  externalArchiveDir?: string;
  externalArchives?: ExternalArchiveFileInput[];
  requireCompleteRecovery?: boolean;
}): RestoreAgentBackupResult & { ok: true; durationMs: number } {
  const start = Date.now();
  const disposable = mkdtempSync(join(tmpdir(), `noetrel-verify-${opts.expectedAgentId}-`));
  try {
    const res = restoreAgentBackup({ ...opts, targetDir: disposable });
    return { ok: true, ...res, durationMs: Math.max(0, Date.now() - start) };
  } finally {
    rmSync(disposable, { recursive: true, force: true });
  }
}

/** Explicit retention pruning: does NOTHING unless config.autoPrune is true, and NEVER deletes any archive in the last verified recovery chain. */
export function applyAgentBackupRetention(
  agentDir: string,
  config: AgentBackupConfig,
  lastVerifiedFile: string | null,
  protectedChainFiles: readonly string[] = [],
): { removed: string[]; kept: string[] } {
  const dir = join(agentDir, AGENT_BACKUPS_DIR);
  if (!existsSync(dir)) return { removed: [], kept: [] };
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.nbak'))
    .map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (!config.autoPrune) {
    return { removed: [], kept: files.map((f) => f.name) };
  }
  const protectedSet = new Set<string>(protectedChainFiles);
  if (lastVerifiedFile) protectedSet.add(lastVerifiedFile);
  const keep = Math.max(1, config.keepCount);
  const kept: string[] = [];
  const removed: string[] = [];
  for (let i = 0; i < files.length; i++) {
    const name = files[i].name;
    if (i < keep || protectedSet.has(name)) {
      kept.push(name);
    } else {
      rmSync(join(dir, name), { force: true });
      removed.push(name);
    }
  }
  return { removed, kept };
}

/** Stores or resolves a per-agent backup passphrase securely inside the agent's own isolated vault. */
export function resolveAgentBackupPassphrase(vault: Vault | undefined, opts: { createIfMissing?: boolean } = {}): string | null {
  if (!vault) return null;
  const existing = vault.get(AGENT_BACKUP_VAULT_KEY);
  if (existing && existing.length >= 20) return existing;
  if (!opts.createIfMissing) return null;
  const fresh = randomBytes(32).toString('hex');
  vault.set(AGENT_BACKUP_VAULT_KEY, fresh);
  return fresh;
}

const activeBackupLocks = new Set<string>();

/**
 * Verifies that the latest recorded verified backup archive still exists and passes cryptographic integrity checks.
 * Detects post-backup corruption or deletion so readiness never reports stale/corrupted rollback evidence as valid.
 */
export function verifyLatestAgentBackupHealth(opts: {
  agentId: string;
  agentDir: string;
  passphrase?: string;
}): { valid: boolean; reason?: string; file?: string; backupId?: string } {
  const state = readAgentBackupState(opts.agentDir);
  const targetFile = state.lastVerifiedFile ?? state.lastBackupFile;
  if (!state.lastVerifiedRestoreAt || !targetFile) {
    return { valid: false, reason: 'No verified encrypted backup restore has been completed for this companion.' };
  }
  const full = join(opts.agentDir, AGENT_BACKUPS_DIR, targetFile);
  if (!existsSync(full)) {
    return { valid: false, reason: `Verified backup archive missing on disk: ${targetFile}` };
  }
  if (!state.recoveryChainValid) {
    return { valid: false, reason: state.lastError ?? 'Recovery chain marked invalid.' };
  }
  if (opts.passphrase) {
    try {
      verifyAgentBackup({ file: full, expectedAgentId: opts.agentId, passphrase: opts.passphrase });
      for (const anc of state.recoveryChainFiles) {
        const ancFull = join(opts.agentDir, AGENT_BACKUPS_DIR, anc);
        if (!existsSync(ancFull)) return { valid: false, reason: `Missing recovery chain ancestor: ${anc}` };
        verifyAgentBackup({ file: ancFull, expectedAgentId: opts.agentId, passphrase: opts.passphrase });
      }
    } catch (err) {
      return { valid: false, reason: `Latest verified backup failed integrity check: ${(err as Error).message}` };
    }
  }
  return { valid: true, file: targetFile, ...(state.lastVerifiedBackupId ? { backupId: state.lastVerifiedBackupId } : {}) };
}

export interface RunScheduledBackupOptions {
  agentId: string;
  agentDir: string;
  passphrase: string;
  kind?: 'full' | 'incremental';
  saraVersion?: string;
  now?: Date;
  availableBytesProbe?: (dir: string) => number;
  tempAvailableBytesProbe?: (dir: string) => number;
  simulateInterruptAfterHeader?: boolean;
}

export interface RunScheduledBackupResult {
  ok: boolean;
  skippedOverlap?: boolean;
  file?: string;
  archiveSizeBytes?: number;
  manifest?: AgentBackupManifest;
  verified: boolean;
  chainLength?: number;
  restoreDurationMs?: number;
  peakMemoryBytes?: number;
  error?: string;
}

/**
 * Executes one complete per-agent encrypted backup + isolated disposable restore verification cycle.
 * Enforces overlap locking, disk preflight, atomic preservation of prior valid backups on failure,
 * chain-safe retention, and only records verified success AFTER restore verification passes.
 */
export function runScheduledAgentBackup(opts: RunScheduledBackupOptions): RunScheduledBackupResult {
  validateAgentId(opts.agentId);
  const lockKey = `${opts.agentId}:${opts.agentDir}`;
  if (activeBackupLocks.has(lockKey)) {
    return { ok: false, skippedOverlap: true, verified: false, error: 'Backup already in progress for this companion' };
  }
  activeBackupLocks.add(lockKey);
  const now = opts.now ?? new Date();
  const state = readAgentBackupState(opts.agentDir);
  const bakDir = join(opts.agentDir, AGENT_BACKUPS_DIR);
  mkdirSync(bakDir, { recursive: true, mode: 0o700 });

  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const wantIncremental = opts.kind === 'incremental' || (opts.kind === undefined && state.config.preferIncremental);
  const kind = wantIncremental && state.lastVerifiedFile ? 'inc' : 'full';
  const fileName = `abak-${opts.agentId}-${stamp}-${kind}.nbak`;
  const outFile = join(bakDir, fileName);

  let baseManifest: AgentBackupManifest | undefined;
  let baseFileName: string | undefined;
  let baseChain: string[] = [];

  try {
    if (wantIncremental && state.lastVerifiedFile) {
      const candidateBase = join(bakDir, state.lastVerifiedFile);
      if (existsSync(candidateBase)) {
        try {
          const verifiedBase = verifyAgentBackup({
            file: candidateBase,
            expectedAgentId: opts.agentId,
            passphrase: opts.passphrase,
          });
          baseManifest = verifiedBase.manifest;
          baseFileName = state.lastVerifiedFile;
          baseChain = [...state.recoveryChainFiles];
        } catch {
          // Base corrupted or unreadable -> fall back safely to a fresh full backup.
          baseManifest = undefined;
          baseFileName = undefined;
        }
      }
    }

    const manifest = createAgentBackup({
      agentId: opts.agentId,
      agentDir: opts.agentDir,
      outFile,
      passphrase: opts.passphrase,
      saraVersion: opts.saraVersion ?? '9.4.2',
      includeCredentials: state.config.includeCredentials,
      now,
      ...(baseManifest ? { baseManifest, baseFileName } : {}),
      safetyMarginMiB: state.config.safetyMarginMiB,
      ...(opts.availableBytesProbe ? { availableBytesProbe: opts.availableBytesProbe } : {}),
      ...(opts.tempAvailableBytesProbe ? { tempAvailableBytesProbe: opts.tempAvailableBytesProbe } : {}),
      ...(opts.simulateInterruptAfterHeader ? { simulateInterruptAfterHeader: true } : {}),
    });

    // Mandatory independent disposable restore verification BEFORE recording verified success!
    const drill = verifyAgentBackupRestore({
      file: outFile,
      archiveDir: bakDir,
      expectedAgentId: opts.agentId,
      passphrase: opts.passphrase,
    });

    const archiveSizeBytes = statSync(outFile).size;
    const peakMemoryBytes = process.memoryUsage().rss;
    const nextChainFiles = manifest.kind === 'incremental' ? [...new Set([...baseChain, ...(baseFileName ? [baseFileName] : []), fileName])] : [fileName];
    const nextScheduledAt = state.config.scheduledEnabled
      ? new Date(now.getTime() + state.config.intervalHours * 3_600_000).toISOString()
      : null;

    const nextState: AgentBackupState = {
      ...state,
      lastAttemptAt: now.toISOString(),
      lastSuccessAt: now.toISOString(),
      lastBackupId: manifest.backupId,
      lastBackupFile: fileName,
      lastBackupKind: manifest.kind,
      lastArchiveSizeBytes: archiveSizeBytes,
      lastVerifiedRestoreAt: now.toISOString(),
      lastVerifiedBackupId: manifest.backupId,
      lastVerifiedFile: fileName,
      lastRestoreDurationMs: drill.durationMs,
      lastPeakMemoryBytes: peakMemoryBytes,
      nextScheduledAt,
      recoveryChainValid: true,
      recoveryChainLength: drill.chainLength,
      recoveryChainFiles: nextChainFiles,
      lastError: null,
      lastCoverageLimitations: manifest.coverageLimitations,
    };
    writeAgentBackupState(opts.agentDir, nextState);
    applyAgentBackupRetention(opts.agentDir, state.config, fileName, nextChainFiles);

    return {
      ok: true,
      file: fileName,
      archiveSizeBytes,
      manifest,
      verified: true,
      chainLength: drill.chainLength,
      restoreDurationMs: drill.durationMs,
      peakMemoryBytes,
    };
  } catch (err) {
    // Preserve previous valid backup & verified restore state on any failure!
    const msg = (err as Error).message;
    writeAgentBackupState(opts.agentDir, {
      ...state,
      lastAttemptAt: now.toISOString(),
      lastError: msg,
    });
    return { ok: false, verified: false, error: msg };
  } finally {
    activeBackupLocks.delete(lockKey);
  }
}

/**
 * Internal per-agent scheduled backup tick invoked by ReminderScheduler (no external cron/watchers).
 * Does NOTHING while config.scheduledEnabled is false (the default).
 */
export function agentBackupTick(
  app: Pick<AppContext, 'companionId' | 'dataDir' | 'demo' | 'member' | 'vault'>,
  now: Date,
  opts: { availableBytesProbe?: (dir: string) => number; tempAvailableBytesProbe?: (dir: string) => number } = {},
): RunScheduledBackupResult | null {
  if (app.demo || app.member || !app.companionId || !app.dataDir) return null;
  const state = readAgentBackupState(app.dataDir);
  if (!state.config.scheduledEnabled) return null;
  const intervalMs = state.config.intervalHours * 3_600_000;
  const lastMs = state.lastSuccessAt ? Date.parse(state.lastSuccessAt) : 0;
  const dueAt = state.nextScheduledAt ? Date.parse(state.nextScheduledAt) : lastMs ? lastMs + intervalMs : 0;
  if (dueAt > 0 && now.getTime() < dueAt) return null;
  const passphrase = resolveAgentBackupPassphrase(app.vault, { createIfMissing: false });
  if (!passphrase) {
    writeAgentBackupState(app.dataDir, {
      ...state,
      lastAttemptAt: now.toISOString(),
      lastError: 'Backup encryption passphrase missing from companion vault',
    });
    return { ok: false, verified: false, error: 'Backup encryption passphrase missing from companion vault' };
  }
  return runScheduledAgentBackup({
    agentId: app.companionId,
    agentDir: app.dataDir,
    passphrase,
    now,
    ...opts,
  });
}

export function getAgentBackupStatus(
  agentId: string,
  agentDir: string,
  opts: { availableBytesProbe?: (dir: string) => number; tempAvailableBytesProbe?: (dir: string) => number } = {},
) {
  const state = readAgentBackupState(agentDir);
  const dir = join(agentDir, AGENT_BACKUPS_DIR);
  const archives = existsSync(dir)
    ? readdirSync(dir)
        .filter((f) => f.endsWith('.nbak'))
        .map((name) => {
          const st = statSync(join(dir, name));
          return { name, sizeBytes: st.size, createdAt: st.mtime.toISOString() };
        })
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    : [];
  const space = estimateAgentBackupSpace(agentDir, {
    safetyMarginMiB: state.config.safetyMarginMiB,
    ...(opts.availableBytesProbe ? { availableBytesProbe: opts.availableBytesProbe } : {}),
    ...(opts.tempAvailableBytesProbe ? { tempAvailableBytesProbe: opts.tempAvailableBytesProbe } : {}),
  });
  const warnings: string[] = [];
  if (!state.lastSuccessAt) warnings.push('No verified encrypted backup has been completed for this companion yet.');
  if (!state.lastVerifiedRestoreAt) warnings.push('No independent restore verification drill has been recorded yet.');
  if (state.lastVerifiedFile && !existsSync(join(dir, state.lastVerifiedFile))) {
    warnings.push(`Latest verified backup archive is missing on disk: ${state.lastVerifiedFile}`);
  }
  if (!space.destinationSufficient) warnings.push('Available destination disk space is below the estimated headroom required for an encrypted backup.');
  if (!space.tempSufficient) warnings.push('Available temporary disk space is below the estimated headroom required for backup & restore verification.');
  if (!state.config.includeCredentials) warnings.push('Encrypted vault credentials are excluded unless explicitly opted in.');
  if (state.lastError) warnings.push(`Last backup error: ${state.lastError}`);
  return {
    agentId,
    config: state.config,
    lastAttemptAt: state.lastAttemptAt,
    lastSuccessAt: state.lastSuccessAt,
    lastBackupId: state.lastBackupId,
    lastBackupFile: state.lastBackupFile,
    lastBackupKind: state.lastBackupKind,
    lastArchiveSizeBytes: state.lastArchiveSizeBytes,
    lastVerifiedRestoreAt: state.lastVerifiedRestoreAt,
    lastVerifiedBackupId: state.lastVerifiedBackupId,
    lastVerifiedFile: state.lastVerifiedFile,
    lastRestoreDurationMs: state.lastRestoreDurationMs,
    lastPeakMemoryBytes: state.lastPeakMemoryBytes,
    nextScheduledAt: state.nextScheduledAt,
    recoveryChain: {
      valid: state.recoveryChainValid && (!state.lastVerifiedFile || existsSync(join(dir, state.lastVerifiedFile))),
      length: state.recoveryChainLength,
      files: state.recoveryChainFiles,
    },
    lastError: state.lastError,
    coverageLimitations: state.lastCoverageLimitations,
    archives,
    storage: space,
    warnings,
  };
}
