// Permanent regression tests for:
// 1) External recovery/ exclusion disclosure, safe agent-bound external inventory (zero private filenames/paths/secrets),
//    non-migration data under recovery/, self-contained backup non-spuriousness, native-only vs combined recovery verdicts,
//    and fail-closed rejection of missing, swapped, corrupted, extra, or foreign-agent external files.
// 2) Bounded-memory streaming legacy v1 verification, full & incremental restoration, conversion to separated format,
//    original immutability, inactive candidate verification, and fail-closed refusal BEFORE materializing targetDir
//    on wrong passphrase, modified archive bytes, wrong agentId, missing parent, and insufficient free space.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  copyFileSync,
  existsSync,
  ftruncateSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { after, describe, it } from 'node:test';
import {
  convertLegacyLargeBackup,
  createAgentBackup,
  EXTERNAL_ARCHIVE_SIDECAR_FILE,
  MAX_NBAK_V1_ARCHIVE_BYTES,
  restoreAgentBackup,
  restoreCombinedAgentBackup,
  restoreLegacyLargeBackup,
  sha256FileBounded,
  verifyAgentBackup,
  verifyLegacyLargeBackup,
  writeExternalArchiveSidecar,
} from '../src/preservation/agent-backup.ts';

const dirs: string[] = [];
function tempDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function seedAgentSqlite(agentDir: string, agentId: string, leasePhase: 'staged-inactive' | 'cutover-active' = 'staged-inactive'): void {
  const db = new DatabaseSync(join(agentDir, 'sara.db'));
  try {
    db.exec(`
      CREATE TABLE conversations(id TEXT PRIMARY KEY, title TEXT);
      CREATE TABLE messages(id TEXT PRIMARY KEY, conv_id TEXT, body TEXT);
      CREATE TABLE memories(id TEXT PRIMARY KEY, content TEXT);
      CREATE TABLE native_work(id TEXT PRIMARY KEY, name TEXT);
      CREATE TABLE history_archive(id TEXT PRIMARY KEY, payload TEXT);
      CREATE TABLE migration_lease(
        agent TEXT PRIMARY KEY,
        holder TEXT NOT NULL,
        phase TEXT NOT NULL,
        epoch INTEGER NOT NULL,
        generation INTEGER NOT NULL,
        source_fingerprint TEXT
      );
    `);
    db.prepare('INSERT INTO conversations VALUES(?, ?)').run('c1', 'Synthetic Session');
    db.prepare('INSERT INTO messages VALUES(?, ?, ?)').run('m1', 'c1', 'Hello isolated world');
    db.prepare('INSERT INTO memories VALUES(?, ?)').run('mem1', 'Synthetic memory record');
    db.prepare('INSERT INTO migration_lease VALUES(?, ?, ?, ?, ?, ?)').run(
      agentId,
      leasePhase === 'cutover-active' ? 'candidate' : 'source',
      leasePhase,
      1,
      1,
      'a'.repeat(64),
    );
  } finally {
    db.close();
  }
}

after(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});

describe('Backup external-archive disclosure & combined recovery', () => {
  it('self-contained backup without recovery/ files does not spuriously require external files', () => {
    const root = tempDir('noetrel-self-contained-');
    const src = join(root, 'agent-a');
    mkdirSync(join(src, 'recovery'), { recursive: true }); // Empty recovery/ dir should still be self-contained!
    writeFileSync(join(src, 'local.txt'), 'self-contained payload');
    seedAgentSqlite(src, 'alpha-one');

    const pass = randomBytes(32).toString('hex');
    const bak = join(root, 'self.nbak');
    const manifest = createAgentBackup({ agentId: 'alpha-one', agentDir: src, outFile: bak, passphrase: pass });

    assert.equal(manifest.selfContained, true);
    assert.equal(manifest.externalArchives, undefined);
    assert.equal(
      manifest.coverageLimitations.some((s) => /recovery|external source/i.test(s)),
      false,
      'Self-contained backup must not emit spurious recovery/ limitation',
    );

    const restored = restoreAgentBackup({ file: bak, targetDir: join(root, 'out-1'), passphrase: pass, expectedAgentId: 'alpha-one' });
    assert.equal(restored.completeRecovery, true);
    assert.equal(restored.recoveryCompleteness, 'complete-self-contained');
    assert.equal(restored.externalArchiveReport.required, false);
    assert.equal(restored.externalArchiveReport.verified, true);
    assert.equal(restored.restoredCandidateInactive, true);

    const combined = restoreCombinedAgentBackup({ file: bak, targetDir: join(root, 'out-2'), passphrase: pass, expectedAgentId: 'alpha-one' });
    assert.equal(combined.completeRecovery, true);
    assert.equal(combined.recoveryCompleteness, 'complete-self-contained');
  });

  it('discloses excluded recovery/ external archives and non-migration data without leaking filenames or contents', () => {
    const root = tempDir('noetrel-ext-disclose-');
    const src = join(root, 'agent-b');
    mkdirSync(join(src, 'recovery', 'archives'), { recursive: true });
    mkdirSync(join(src, 'recovery', 'personal'), { recursive: true });
    writeFileSync(join(src, 'local.txt'), 'included-native');
    writeFileSync(join(src, 'recovery', 'archives', 'secret-source-2026.tar.gz.enc'), 'ENCRYPTED-SOURCE-ARCHIVE-BODY-SECRET-123');
    writeFileSync(join(src, 'recovery', 'personal', 'private-preexisting-notes.txt'), 'PREEXISTING-NON-MIGRATION-CONTENT-456');
    seedAgentSqlite(src, 'bravo-two');

    const pass = randomBytes(32).toString('hex');
    const bak = join(root, 'sep.nbak');
    const manifest = createAgentBackup({ agentId: 'bravo-two', agentDir: src, outFile: bak, passphrase: pass });

    assert.equal(manifest.selfContained, false);
    assert.ok(manifest.externalArchives, 'Expected safe agent-bound externalArchives inventory');
    assert.equal(manifest.externalArchives.agentId, 'bravo-two');
    assert.equal(manifest.externalArchives.count, 2);
    assert.equal(manifest.externalArchives.externalArchiveCount, 1);
    assert.equal(manifest.externalArchives.nonMigrationCount, 1);
    assert.equal(
      manifest.coverageLimitations.some((s) => /recovery|external source/i.test(s)),
      true,
      'Must disclose recovery/ exclusion in coverageLimitations',
    );
    assert.equal(
      manifest.coverageLimitations.some((s) => /non-migration/i.test(s)),
      true,
      'Must disclose pre-existing non-migration files under recovery/',
    );

    // Zero leakage of private filenames, absolute paths, or file contents in serialized manifest!
    const serialized = JSON.stringify(manifest);
    assert.equal(serialized.includes('secret-source-2026'), false, 'Manifest must not leak external archive filename');
    assert.equal(serialized.includes('private-preexisting-notes'), false, 'Manifest must not leak non-migration filename');
    assert.equal(serialized.includes('ENCRYPTED-SOURCE-ARCHIVE-BODY'), false, 'Manifest must not leak archive contents');
    assert.equal(serialized.includes('PREEXISTING-NON-MIGRATION-CONTENT'), false, 'Manifest must not leak non-migration contents');
    assert.equal(serialized.includes(root), false, 'Manifest must not leak absolute host paths');

    // Native-only restore MUST NOT be presented as complete recovery of source history!
    const nativeOnlyTarget = join(root, 'native-only');
    const nativeOnly = restoreAgentBackup({ file: bak, targetDir: nativeOnlyTarget, passphrase: pass, expectedAgentId: 'bravo-two' });
    assert.equal(nativeOnly.completeRecovery, false);
    assert.equal(nativeOnly.recoveryCompleteness, 'native-only-missing-external');
    assert.equal(nativeOnly.externalArchiveReport.required, true);
    assert.equal(nativeOnly.externalArchiveReport.verified, false);
    assert.equal(existsSync(join(nativeOnlyTarget, 'recovery')), false);

    // Combined restore without externalArchiveDir MUST fail closed BEFORE materializing targetDir!
    const refusedTarget = join(root, 'refused-no-ext');
    assert.throws(
      () => restoreCombinedAgentBackup({ file: bak, targetDir: refusedTarget, passphrase: pass, expectedAgentId: 'bravo-two' }),
      /Incomplete recovery refused|NOT a complete recovery/i,
    );
    assert.equal(existsSync(refusedTarget), false, 'Refused combined restore must not materialize targetDir');

    // Full combined recovery in a fresh directory succeeds and restores ALL files byte-for-byte!
    const combinedTarget = join(root, 'combined-ok');
    const combined = restoreCombinedAgentBackup({
      file: bak,
      targetDir: combinedTarget,
      passphrase: pass,
      expectedAgentId: 'bravo-two',
      externalArchiveDir: join(src, 'recovery'),
    });
    assert.equal(combined.completeRecovery, true);
    assert.equal(combined.recoveryCompleteness, 'complete-with-external');
    assert.equal(combined.restoredExternalFiles, 2);
    assert.equal(combined.externalArchiveReport.verified, true);
    assert.equal(readFileSync(join(combinedTarget, 'local.txt'), 'utf8'), 'included-native');
    assert.equal(
      readFileSync(join(combinedTarget, 'recovery', 'archives', 'secret-source-2026.tar.gz.enc'), 'utf8'),
      'ENCRYPTED-SOURCE-ARCHIVE-BODY-SECRET-123',
    );
    assert.equal(
      readFileSync(join(combinedTarget, 'recovery', 'personal', 'private-preexisting-notes.txt'), 'utf8'),
      'PREEXISTING-NON-MIGRATION-CONTENT-456',
    );
  });

  it('rejects missing, swapped, corrupted, extra, and foreign-agent external files before materializing targetDir', () => {
    const root = tempDir('noetrel-ext-neg-');
    const src = join(root, 'agent-c');
    mkdirSync(join(src, 'recovery'), { recursive: true });
    writeFileSync(join(src, 'local.txt'), 'native-c');
    writeFileSync(join(src, 'recovery', 'part-a.enc'), 'PAYLOAD-ALPHA-AAAA');
    writeFileSync(join(src, 'recovery', 'part-b.enc'), 'PAYLOAD-BRAVO-BBBB');
    seedAgentSqlite(src, 'charlie-3');

    const pass = randomBytes(32).toString('hex');
    const bak = join(root, 'c.nbak');
    const manifest = createAgentBackup({ agentId: 'charlie-3', agentDir: src, outFile: bak, passphrase: pass });

    // 1. Missing external file
    const missingDir = join(root, 'ext-missing');
    mkdirSync(missingDir, { recursive: true });
    copyFileSync(join(src, 'recovery', 'part-a.enc'), join(missingDir, 'part-a.enc'));
    const outMissing = join(root, 'out-missing');
    assert.throws(
      () => restoreCombinedAgentBackup({ file: bak, targetDir: outMissing, passphrase: pass, expectedAgentId: 'charlie-3', externalArchiveDir: missingDir }),
      /Missing 1 required external file/i,
    );
    assert.equal(existsSync(outMissing), false);

    // 2. Swapped external files (part-a has part-b bytes and vice versa)
    const swappedDir = join(root, 'ext-swapped');
    mkdirSync(swappedDir, { recursive: true });
    copyFileSync(join(src, 'recovery', 'part-b.enc'), join(swappedDir, 'part-a.enc'));
    copyFileSync(join(src, 'recovery', 'part-a.enc'), join(swappedDir, 'part-b.enc'));
    const outSwapped = join(root, 'out-swapped');
    assert.throws(
      () => restoreCombinedAgentBackup({ file: bak, targetDir: outSwapped, passphrase: pass, expectedAgentId: 'charlie-3', externalArchiveDir: swappedDir }),
      /Swapped external file/i,
    );
    assert.equal(existsSync(outSwapped), false);

    // 3. Corrupted external file (1 byte changed)
    const corruptDir = join(root, 'ext-corrupt');
    mkdirSync(corruptDir, { recursive: true });
    copyFileSync(join(src, 'recovery', 'part-a.enc'), join(corruptDir, 'part-a.enc'));
    writeFileSync(join(corruptDir, 'part-b.enc'), 'PAYLOAD-BRAVO-BBBX');
    const outCorrupt = join(root, 'out-corrupt');
    assert.throws(
      () => restoreCombinedAgentBackup({ file: bak, targetDir: outCorrupt, passphrase: pass, expectedAgentId: 'charlie-3', externalArchiveDir: corruptDir }),
      /Corrupted or mismatched external file/i,
    );
    assert.equal(existsSync(outCorrupt), false);

    // 4. Foreign-agent external archive sidecar (even if files match!)
    const foreignDir = join(root, 'ext-foreign');
    mkdirSync(foreignDir, { recursive: true });
    copyFileSync(join(src, 'recovery', 'part-a.enc'), join(foreignDir, 'part-a.enc'));
    copyFileSync(join(src, 'recovery', 'part-b.enc'), join(foreignDir, 'part-b.enc'));
    writeExternalArchiveSidecar(foreignDir, { ...manifest.externalArchives!, agentId: 'delta-four' });
    const outForeignSidecar = join(root, 'out-foreign-sidecar');
    assert.throws(
      () => restoreCombinedAgentBackup({ file: bak, targetDir: outForeignSidecar, passphrase: pass, expectedAgentId: 'charlie-3', externalArchiveDir: foreignDir }),
      /Foreign-agent external archive/i,
    );
    assert.equal(existsSync(outForeignSidecar), false);

    // 5. Foreign-agent external file from another companion (different filename/content)
    const foreignFileDir = join(root, 'ext-foreign-file');
    mkdirSync(foreignFileDir, { recursive: true });
    copyFileSync(join(src, 'recovery', 'part-a.enc'), join(foreignFileDir, 'part-a.enc'));
    copyFileSync(join(src, 'recovery', 'part-b.enc'), join(foreignFileDir, 'part-b.enc'));
    writeFileSync(join(foreignFileDir, 'other-agent.enc'), 'FOREIGN-AGENT-DATA');
    const outForeignFile = join(root, 'out-foreign-file');
    assert.throws(
      () => restoreCombinedAgentBackup({ file: bak, targetDir: outForeignFile, passphrase: pass, expectedAgentId: 'charlie-3', externalArchiveDir: foreignFileDir }),
      /Unexpected, relocated, or foreign-agent external file/i,
    );
    assert.equal(existsSync(outForeignFile), false);

    // 6. Foreign externalArchiveAgentId flag rejected explicitly
    const outForeignFlag = join(root, 'out-foreign-flag');
    assert.throws(
      () =>
        restoreCombinedAgentBackup({
          file: bak,
          targetDir: outForeignFlag,
          passphrase: pass,
          expectedAgentId: 'charlie-3',
          externalArchiveDir: join(src, 'recovery'),
          externalArchiveAgentId: 'delta-four',
        }),
      /Foreign-agent external archive/i,
    );
    assert.equal(existsSync(outForeignFlag), false);
    assert.equal(existsSync(join(foreignDir, EXTERNAL_ARCHIVE_SIDECAR_FILE)), true);
  });
});

describe('Bounded-memory streaming legacy v1 recovery & conversion', () => {
  it('preserves early supported-limit refusal on synchronous verifyAgentBackup / restoreAgentBackup', () => {
    const root = tempDir('noetrel-sparse-limit-');
    const sparse = join(root, 'sparse.nbak');
    const fd = openSync(sparse, 'wx');
    try {
      ftruncateSync(fd, MAX_NBAK_V1_ARCHIVE_BYTES + 1);
    } finally {
      closeSync(fd);
    }
    const pass = randomBytes(32).toString('hex');
    assert.throws(
      () => verifyAgentBackup({ file: sparse, expectedAgentId: 'demo-one', passphrase: pass }),
      /supported limit/i,
    );
    assert.throws(
      () => restoreAgentBackup({ file: sparse, targetDir: join(root, 'out'), expectedAgentId: 'demo-one', passphrase: pass }),
      /supported limit/i,
    );
  });

  it('recovers full and incremental chains via bounded-memory streaming, checks all negative gates before materializing targetDir, and converts cleanly', async () => {
    const root = tempDir('noetrel-stream-rec-');
    const src = join(root, 'src-agent');
    const longSub = join(src, 'deep', 'nested', 'a'.repeat(55), 'b'.repeat(55)); // Triggers PAX >100-byte tar path!
    mkdirSync(longSub, { recursive: true });
    writeFileSync(join(src, 'blob-1.bin'), randomBytes(512 * 1024));
    writeFileSync(join(src, 'blob-2.bin'), randomBytes(512 * 1024));
    writeFileSync(join(longSub, 'long-named-file.bin'), randomBytes(64 * 1024));
    writeFileSync(join(src, 'empty.txt'), '');
    seedAgentSqlite(src, 'echo-five', 'staged-inactive');

    const pass = randomBytes(32).toString('hex');
    const bakDir = join(root, 'archives');
    mkdirSync(bakDir, { recursive: true });
    const fullFile = join(bakDir, 'full.nbak');
    const mFull = createAgentBackup({ agentId: 'echo-five', agentDir: src, outFile: fullFile, passphrase: pass });

    // Mutate agent & create incremental child backup
    writeFileSync(join(src, 'blob-2.bin'), randomBytes(384 * 1024));
    writeFileSync(join(src, 'added-in-inc.txt'), 'incremental-update-v2');
    rmSync(join(src, 'empty.txt'));
    const incFile = join(bakDir, 'inc.nbak');
    createAgentBackup({
      agentId: 'echo-five',
      agentDir: src,
      outFile: incFile,
      passphrase: pass,
      baseManifest: mFull,
      baseFileName: 'full.nbak',
    });

    const origFullSha = sha256FileBounded(fullFile);
    const origIncSha = sha256FileBounded(incFile);

    // 1. Streaming read-only verify
    const verified = await verifyLegacyLargeBackup({ file: fullFile, expectedAgentId: 'echo-five', passphrase: pass });
    assert.equal(verified.ok, true);
    assert.equal(verified.manifest.backupId, mFull.backupId);

    // 2. Streaming full restore
    const outFull = join(root, 'restored-full');
    const rFull = await restoreLegacyLargeBackup({ file: fullFile, targetDir: outFull, expectedAgentId: 'echo-five', passphrase: pass });
    assert.equal(rFull.sqliteIntegrityOk, true);
    assert.equal(rFull.restoredCandidateInactive, true);
    assert.equal(rFull.chainLength, 1);
    assert.equal(sha256FileBounded(join(outFull, 'blob-1.bin')), mFull.sums['blob-1.bin']);
    assert.equal(existsSync(join(outFull, 'empty.txt')), true);

    // 3. Streaming incremental restore (checks deleted file removed, modified file updated, PAX long path preserved)
    const outInc = join(root, 'restored-inc');
    const rInc = await restoreLegacyLargeBackup({
      file: incFile,
      archiveDir: bakDir,
      targetDir: outInc,
      expectedAgentId: 'echo-five',
      passphrase: pass,
    });
    assert.equal(rInc.sqliteIntegrityOk, true);
    assert.equal(rInc.restoredCandidateInactive, true);
    assert.equal(rInc.chainLength, 2);
    assert.equal(readFileSync(join(outInc, 'added-in-inc.txt'), 'utf8'), 'incremental-update-v2');
    assert.equal(existsSync(join(outInc, 'empty.txt')), false);
    assert.equal(
      sha256FileBounded(join(outInc, 'deep', 'nested', 'a'.repeat(55), 'b'.repeat(55), 'long-named-file.bin')),
      sha256FileBounded(join(longSub, 'long-named-file.bin')),
    );

    // 4. Negative gates MUST ALL FAIL BEFORE MATERIALIZING targetDir!
    // 4a. Wrong passphrase
    const badPassTarget = join(root, 'neg-wrong-pass');
    await assert.rejects(
      () => restoreLegacyLargeBackup({ file: fullFile, targetDir: badPassTarget, expectedAgentId: 'echo-five', passphrase: 'wrong-passphrase-1234567890' }),
      /authentication|integrity|wrong key/i,
    );
    assert.equal(existsSync(badPassTarget), false);

    // 4b. Wrong agentId (AAD mismatch)
    const badAgentTarget = join(root, 'neg-wrong-agent');
    await assert.rejects(
      () => restoreLegacyLargeBackup({ file: fullFile, targetDir: badAgentTarget, expectedAgentId: 'other-six', passphrase: pass }),
      /authentication|integrity|cross-agent/i,
    );
    assert.equal(existsSync(badAgentTarget), false);

    // 4c. Modified archive (1-byte flip in ciphertext AND 1-byte flip in authTag)
    const tamperedCipher = join(root, 'tampered-cipher.nbak');
    const rawBuf = Buffer.from(readFileSync(fullFile));
    rawBuf[Math.floor(rawBuf.length / 2)] ^= 0x01;
    writeFileSync(tamperedCipher, rawBuf);
    const badCipherTarget = join(root, 'neg-tamper-cipher');
    await assert.rejects(
      () => restoreLegacyLargeBackup({ file: tamperedCipher, targetDir: badCipherTarget, expectedAgentId: 'echo-five', passphrase: pass }),
      /authentication|integrity|corrupt|tar/i,
    );
    assert.equal(existsSync(badCipherTarget), false);

    const tamperedTag = join(root, 'tampered-tag.nbak');
    const tagBuf = Buffer.from(readFileSync(fullFile));
    tagBuf[tagBuf.length - 1] ^= 0x80;
    writeFileSync(tamperedTag, tagBuf);
    const badTagTarget = join(root, 'neg-tamper-tag');
    await assert.rejects(
      () => restoreLegacyLargeBackup({ file: tamperedTag, targetDir: badTagTarget, expectedAgentId: 'echo-five', passphrase: pass }),
      /authentication|integrity/i,
    );
    assert.equal(existsSync(badTagTarget), false);

    // 4d. Missing parent archive for incremental restore
    const orphanDir = join(root, 'orphan-dir');
    mkdirSync(orphanDir, { recursive: true });
    const orphanInc = join(orphanDir, 'inc.nbak');
    copyFileSync(incFile, orphanInc);
    const missingParentTarget = join(root, 'neg-missing-parent');
    await assert.rejects(
      () => restoreLegacyLargeBackup({ file: orphanInc, archiveDir: orphanDir, targetDir: missingParentTarget, expectedAgentId: 'echo-five', passphrase: pass }),
      /requires its verified base backup archive/i,
    );
    assert.equal(existsSync(missingParentTarget), false);

    // 4e. Insufficient free space fails before materializing targetDir
    const lowDiskTarget = join(root, 'neg-low-disk');
    await assert.rejects(
      () =>
        restoreLegacyLargeBackup({
          file: fullFile,
          targetDir: lowDiskTarget,
          expectedAgentId: 'echo-five',
          passphrase: pass,
          availableBytesProbe: () => 1024,
        }),
      /Insufficient disk capacity/i,
    );
    assert.equal(existsSync(lowDiskTarget), false);

    // 4f. Active candidate DB refused before materializing targetDir
    const activeSrc = join(root, 'active-src');
    mkdirSync(activeSrc, { recursive: true });
    seedAgentSqlite(activeSrc, 'echo-five', 'cutover-active');
    const activeBak = join(root, 'active.nbak');
    createAgentBackup({ agentId: 'echo-five', agentDir: activeSrc, outFile: activeBak, passphrase: pass });
    const activeTarget = join(root, 'neg-active-candidate');
    await assert.rejects(
      () => restoreLegacyLargeBackup({ file: activeBak, targetDir: activeTarget, expectedAgentId: 'echo-five', passphrase: pass }),
      /must start inactive/i,
    );
    assert.equal(existsSync(activeTarget), false);

    // 5. Conversion to separated format (moves blob-1.bin into external recovery/ and verifies combined restore)
    const convertedBak = join(root, 'converted.nbak');
    const convertedExt = join(root, 'converted-external');
    const conv = await convertLegacyLargeBackup({
      file: incFile,
      archiveDir: bakDir,
      outBackupFile: convertedBak,
      outExternalDir: convertedExt,
      expectedAgentId: 'echo-five',
      passphrase: pass,
      separateRelPaths: ['blob-1.bin'],
    });
    assert.equal(conv.ok, true);
    assert.equal(conv.manifest.selfContained, false);
    assert.equal(conv.separatedFileCount, 1);
    assert.equal(conv.verifiedCombinedRestore.completeRecovery, true);
    assert.equal(conv.verifiedCombinedRestore.recoveryCompleteness, 'complete-with-external');
    assert.ok(statSync(convertedBak).size < statSync(fullFile).size);

    // 6. Originals remained 100% immutable!
    assert.equal(sha256FileBounded(fullFile), origFullSha);
    assert.equal(sha256FileBounded(incFile), origIncSha);
    assert.equal(readdirSync(root).some((n) => n.startsWith('.noetrel-legacy-')), false, 'All temporary staging directories must be cleaned up');
  });

  it('supports offline CLI commands verify-legacy-backup, recover-legacy-backup, convert-legacy-backup, and restore-combined-backup', () => {
    const root = tempDir('noetrel-cli-legacy-');
    const src = join(root, 'cli-agent');
    mkdirSync(join(src, 'recovery'), { recursive: true });
    writeFileSync(join(src, 'local.txt'), 'cli-native');
    writeFileSync(join(src, 'recovery', 'ext-1.enc'), 'cli-external-archive-bytes');
    seedAgentSqlite(src, 'foxtrot-6', 'staged-inactive');

    const pass = randomBytes(32).toString('hex');
    const bak = join(root, 'cli.nbak');
    createAgentBackup({ agentId: 'foxtrot-6', agentDir: src, outFile: bak, passphrase: pass });

    const env = { ...process.env, NOETREL_STRICT_AGENTS: '1', TEST_BAK_PASS: pass };

    const verOut = JSON.parse(
      execFileSync(
        process.execPath,
        ['--no-warnings', 'scripts/migration-acceptance.ts', 'verify-legacy-backup', '--file', bak, '--agent', 'foxtrot-6', '--backup-passphrase-env', 'TEST_BAK_PASS', '--offline'],
        { env, encoding: 'utf8' },
      ),
    );
    assert.equal(verOut.ok, true);
    assert.equal(verOut.manifest.selfContained, false);

    const recTarget = join(root, 'cli-recovered');
    const recOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--no-warnings',
          'scripts/migration-acceptance.ts',
          'recover-legacy-backup',
          '--file',
          bak,
          '--target-dir',
          recTarget,
          '--external-archive-dir',
          join(src, 'recovery'),
          '--agent',
          'foxtrot-6',
          '--backup-passphrase-env',
          'TEST_BAK_PASS',
          '--offline',
          '--assert-complete',
        ],
        { env, encoding: 'utf8' },
      ),
    );
    assert.equal(recOut.completeRecovery, true);
    assert.equal(recOut.recoveryCompleteness, 'complete-with-external');
    assert.equal(readFileSync(join(recTarget, 'recovery', 'ext-1.enc'), 'utf8'), 'cli-external-archive-bytes');

    const combTarget = join(root, 'cli-combined');
    const combOut = JSON.parse(
      execFileSync(
        process.execPath,
        [
          '--no-warnings',
          'scripts/migration-acceptance.ts',
          'restore-combined-backup',
          '--file',
          bak,
          '--target-dir',
          combTarget,
          '--external-archive-dir',
          join(src, 'recovery'),
          '--agent',
          'foxtrot-6',
          '--backup-passphrase-env',
          'TEST_BAK_PASS',
          '--offline',
        ],
        { env, encoding: 'utf8' },
      ),
    );
    assert.equal(combOut.completeRecovery, true);
    assert.equal(combOut.restoredExternalFiles, 1);

    // Without --external-archive-dir, restore-combined-backup MUST exit nonzero and not materialize target!
    const refusedTarget = join(root, 'cli-refused');
    assert.throws(() =>
      execFileSync(
        process.execPath,
        [
          '--no-warnings',
          'scripts/migration-acceptance.ts',
          'restore-combined-backup',
          '--file',
          bak,
          '--target-dir',
          refusedTarget,
          '--agent',
          'foxtrot-6',
          '--backup-passphrase-env',
          'TEST_BAK_PASS',
          '--offline',
        ],
        { env, encoding: 'utf8', stdio: 'pipe' },
      ),
    );
    assert.equal(existsSync(refusedTarget), false);
  });
});
