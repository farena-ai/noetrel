---
name: git-worktree-hygiene
description: "Isolates parallel coding tasks with git worktrees, keeps branches clean, resolves merge conflicts safely, and prunes stale worktrees without losing uncommitted work. Use when juggling parallel tasks, reviewing PRs locally, or cleaning up branches."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "engineering-superpowers"
---

# Git worktree hygiene

## 1. Isolate each task cleanly
- Never mix unrelated edits on the same working tree. Create a dedicated worktree per parallel task (`git worktree add ../wt-<slug> -b <branch>`).
- Verify `git status` and current branch before starting edits or running release/build scripts.

## 2. Keep commits focused and atomic
- Group each commit around one logical change with a clear imperative subject line.
- Stage specific paths rather than blind wildcards when temporary or generated scratch files exist.

## 3. Merge and resolve conflicts deliberately
- Fetch latest upstream before merging or rebasing; inspect `git log --oneline main..HEAD` first.
- On conflicts, read both sides completely, preserve invariants from both branches, and re-run tests after resolving.
- Never force-push shared branches or overwrite unreviewed history without explicit owner approval.

## 4. Clean up safely after landing
- Confirm the branch is merged or archived before removing its worktree (`git worktree remove <path>`, then `git worktree prune`).
- Check `git worktree list` and `git status` to confirm no orphaned temp worktrees or stashes were left behind.
