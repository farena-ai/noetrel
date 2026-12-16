// Detached worktrees are disposable. Only the bounded patch against the pinned
// commit leaves one. No commit, branch, or merge is made in the owner's checkout.
import { lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { unlinkLinks } from '../worktrees.ts';
import { hostFor } from '../workspace-host.ts';
import { crewDeps, crewGit as checked } from './crew.ts';

export async function workerBase(dir: string): Promise<string> {
  if (hostFor(dir)) throw new Error('Worker isolation requires a local checkout.');
  const git = crewDeps.git();
  const root = await checked(git, dir, 'rev-parse', '--show-toplevel');
  if (await realpath(root) !== await realpath(dir)) throw new Error('Worker workspace must be the repository root.');
  const base = await checked(git, dir, 'rev-parse', '--verify', 'HEAD');
  if (!/^[a-f0-9]{40,64}$/.test(base)) throw new Error('No commit for worker isolation.');
  return base;
}

export interface WorkerTree {
  cwd: string;
  snapshot: () => Promise<{ patch: string; changedFiles: string[] }>;
  apply: (patches: string[]) => Promise<void>;
  assertUnchanged: () => Promise<void>;
}

/** Use a private parent directory so both Git's patch files and checkout are exclusive to this invocation. */
export async function withWorkerTree<T>(dir: string, base: string, signal: AbortSignal, work: (tree: WorkerTree) => Promise<T>, branch?: string): Promise<T> {
  signal.throwIfAborted();
  const git = crewDeps.git();
  const parent = await mkdtemp(join(tmpdir(), 'noetrel-worker-'));
  // Git names its shared administrative directory after the checkout basename.
  // Use the random suffix allocated by mkdtemp for parallel workers as well.
  const cwd = join(parent, 'tree-' + basename(parent).slice(-6));
  const file = join(parent, 'change.patch');
  let added = false;
  const run = (...args: string[]) => {
    signal.throwIfAborted();
    return checked(git, cwd, ...args);
  };
  try {
    await checked(git, dir, 'worktree', 'add', '--quiet', ...(branch ? ['-b', branch] : ['--detach']), cwd, base);
    added = true;
    if (await run('rev-parse', 'HEAD') !== base) throw new Error('Worker base changed.');
    let candidate = await run('write-tree');
    return await work({
      cwd,
      async snapshot() {
        await run('add', '-A');
        const changedFiles = (await run('diff', '--cached', '--name-only', '-z', base)).split('\0').filter(Boolean);
        if (!changedFiles.length) throw new Error('No patch produced. The requested change is unverified.');
        await run('diff', '--no-ext-diff', '--no-textconv', '--binary', '--cached', '--output=' + file, base);
        if ((await stat(file)).size > 20_000) throw new Error('Worker patch exceeds 20 KB. Split the change.');
        const patch = await readFile(file, 'utf8');
        if (!patch || patch.includes('\uFFFD')) throw new Error('Worker patch is missing or invalid UTF-8.');
        return { patch, changedFiles };
      },
      async apply(patches) {
        for (const patch of patches) {
          await writeFile(file, patch, { mode: 0o600 });
          try { await run('apply', '--index', '--whitespace=nowarn', file); }
          catch (err) { signal.throwIfAborted(); throw new Error(`Patch conflict: ${(err as Error).message}`); }
        }
        candidate = await run('write-tree');
      },
      async assertUnchanged() {
        if (await run('rev-parse', 'HEAD') !== base || await run('write-tree') !== candidate || await run('diff', '--name-only')) {
          throw new Error('Check changed the candidate. Verification discarded.');
        }
      },
    });
  } finally {
    if (added) {
      if (!(await lstat(cwd)).isDirectory()) throw new Error('Worker tree moved. Cleanup stopped.');
      unlinkLinks(cwd);
      await checked(git, dir, 'worktree', 'remove', '--force', cwd);
      if (branch) await checked(git, dir, 'update-ref', '-d', 'refs/heads/' + branch, base);
    }
    await rm(parent, { recursive: true, force: true, maxRetries: 4 });
  }
}
