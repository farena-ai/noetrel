---
name: dependency-supply-chain-triage
description: "Triages CVEs, Dependabot alerts, lockfile diffs, and supply-chain risks to determine real exploitability and execute minimal safe upgrades. Use when resolving vulnerability alerts, auditing npm/pip/cargo dependencies, or reviewing lockfile updates."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "security-devsecops"
---

# Dependency & supply-chain triage

## 1. Identify the exact vulnerability and reachability
- Inspect the advisory (CVE, affected version range, patched version, severity) and trace where the package appears in lockfiles (`package-lock.json`, `requirements.txt`, etc.).
- Check whether the vulnerable code path is actually reachable at runtime, build-time only, or test-only—never dismiss without verifying.

## 2. Check package authenticity and blast radius
- Verify publisher identity, repository link, release notes, and breaking changes for the target patched version.
- Watch for typosquatting, unexpected install scripts (`postinstall`), and unrelated transitive version jumps.

## 3. Apply the smallest clean upgrade
- Prefer updating the direct dependency or lockfile resolution cleanly rather than risky blanket upgrades.
- Keep pinned versions/digests intact where required by packaging or reproducible-build checks.

## 4. Verify and close the loop
- Re-run security audit/checkers, rebuild any bundled artifacts that embed the package, and run tests covering affected code paths.
- Record the CVE ID, old → new version, and verification result in the commit/changelog.
