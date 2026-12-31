#!/usr/bin/env node
// Builds a genuine Git-free QA acceptance package directly from a committed Git revision
// (using `git archive`) and writes a verified `build-provenance.json` (`noetrel-build-provenance/1`).
// Zero untracked/dirty files, zero forged SHAs, zero private data.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  measureSourceTreeDigest,
  resolveCurrentBuildProvenance,
  type BuildProvenanceFile,
} from '../src/preservation/acceptance-verifier.ts';
import { sha256FileBounded } from '../src/preservation/agent-backup.ts';

function parseArgs(argv: readonly string[]) {
  let outDir = '';
  let archiveOut = '';
  let ref = 'HEAD';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--out') outDir = argv[++i] ?? '';
    else if (a === '--tar') archiveOut = argv[++i] ?? '';
    else if (a === '--ref') ref = argv[++i] ?? 'HEAD';
    else throw Error(`Unknown argument: ${a}`);
  }
  if (!outDir) throw Error('Usage: node scripts/build-qa-package.ts --out <dir> [--tar <file.tar.gz>] [--ref HEAD]');
  return { outDir: resolve(outDir), archiveOut: archiveOut ? resolve(archiveOut) : '', ref };
}

function main() {
  const { outDir, archiveOut, ref } = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(process.cwd());

  // Require clean tracked checkout when exporting HEAD so provenance matches committed Git tree!
  const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: repoRoot, encoding: 'utf8' }).trim();
  if (ref === 'HEAD' && dirty) {
    throw Error(`Refusing to build QA package from dirty tracked checkout:\n${dirty}`);
  }
  const commitSha = execFileSync('git', ['rev-parse', '--verify', `${ref}^{commit}`], { cwd: repoRoot, encoding: 'utf8' }).trim();
  if (!/^[0-9a-f]{40}$/.test(commitSha)) throw Error(`Invalid commit SHA for ${ref}: ${commitSha}`);

  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  // Export clean Git-free tree via `git archive` (zero .git directory, zero ignored/private files)
  const tmpTar = join(dirname(outDir), `.qa-export-${commitSha.slice(0, 12)}.tar`);
  try {
    execFileSync('git', ['archive', '--format=tar', `--output=${tmpTar}`, commitSha], { cwd: repoRoot, stdio: 'pipe' });
    execFileSync('tar', ['-xf', tmpTar, '-C', outDir], { stdio: 'pipe' });
  } finally {
    rmSync(tmpTar, { force: true });
  }

  if (existsSync(join(outDir, '.git'))) {
    throw Error('QA package must be Git-free (.git unexpectedly present)');
  }

  const pkg = JSON.parse(readFileSync(join(outDir, 'package.json'), 'utf8')) as { version?: string };
  const version = pkg.version ?? 'unknown';
  const sourceTreeDigest = measureSourceTreeDigest(outDir);

  const provFile: BuildProvenanceFile = {
    format: 'noetrel-build-provenance/1',
    version,
    commitSha,
    sourceTreeDigest,
  };
  writeFileSync(join(outDir, 'build-provenance.json'), JSON.stringify(provFile, null, 2) + '\n', 'utf8');

  // Independently verify Git-free provenance measurement from inside the exported directory!
  const verified = resolveCurrentBuildProvenance(outDir);
  if (verified.source !== 'build-provenance-file' || verified.commitSha !== commitSha || verified.sourceTreeDigest !== sourceTreeDigest) {
    throw Error(`Git-free provenance verification failed: ${JSON.stringify(verified)}`);
  }

  let archiveSha256: string | null = null;
  let archiveBytes: number | null = null;
  if (archiveOut) {
    mkdirSync(dirname(archiveOut), { recursive: true });
    rmSync(archiveOut, { force: true });
    execFileSync('tar', ['-czf', archiveOut, '-C', outDir, '.'], { stdio: 'pipe' });
    archiveSha256 = sha256FileBounded(archiveOut);
    archiveBytes = statSync(archiveOut).size;
  }

  const manifestSha = createHash('sha256').update(readFileSync(join(outDir, 'build-provenance.json'))).digest('hex');
  console.log(
    JSON.stringify(
      {
        ok: true,
        outDir,
        version,
        commitSha,
        sourceTreeDigest,
        provenanceSource: verified.source,
        buildProvenanceFileSha256: manifestSha,
        ...(archiveOut ? { archivePath: archiveOut, archiveBytes, archiveSha256 } : {}),
      },
      null,
      2,
    ),
  );
}

main();
