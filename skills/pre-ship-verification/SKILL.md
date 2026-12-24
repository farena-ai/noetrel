---
name: pre-ship-verification
description: "Runs an evidence-backed verification gate before committing, pushing, or releasing: diff audit, typecheck, tests, secret hygiene, and real command outputs. Use when preparing a commit, pull request, deployment, or release."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "engineering-superpowers"
---

# Pre-ship verification gate

## 1. Inspect the exact diff
- Run `git status` and `git diff --stat` to verify every modified or untracked file belongs in this change.
- Scan the diff for leftover debug logs, temporary files, hardcoded URLs/paths, commented-out tests, or unintended formatting churn.

## 2. Run static checks and typecheck
- Execute the project's typechecker, linter, and schema/translation checks.
- Fix every error before continuing—never silence errors with blind casts or disabled rules.

## 3. Run real tests (no assumed passes)
- Run all tests covering the changed modules first, then the full project check suite.
- Verify fresh output after your final edit; never cite an earlier test run after modifying files.

## 4. Check security, privacy, and rollback safety
- Confirm zero API keys, tokens, passwords, private IPs, or personal data appear in tracked changes.
- Verify destructive or external actions remain gated behind approvals and that rollback is straightforward.

## 5. Produce a concise verification receipt
- List the exact commands run, pass/fail counts, and any untested surfaces or known limitations honestly.
