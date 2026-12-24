---
name: test-driven-development
description: "Builds features and bug fixes test-first using strict Red, Green, Refactor cycles so every behavior is proven before and after editing. Use when implementing a new feature, fixing a bug, or hardening logic that needs repeatable regression coverage."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "engineering-superpowers"
---

# Test-driven development (Red → Green → Refactor)

## 1. Define the contract first
- State the exact inputs, expected outputs, error cases, and edge cases in 3–5 bullet points before touching production code.
- Identify the narrowest test file or suite that exercises this behavior without slow external dependencies.

## 2. Red — write one failing test
- Add a focused test that asserts the desired behavior or reproduces the exact bug.
- Run ONLY that test and confirm it fails for the expected reason (not a syntax error or wrong import).

## 3. Green — write the smallest working code
- Implement the cleanest, minimal change needed to make the failing test pass.
- Avoid speculative abstractions or unrelated refactors while the test is red.
- Re-run the targeted test and verify it turns green.

## 4. Refactor — tighten while green
- Clean up naming, duplication, edge cases, and types without changing behavior.
- Add boundary-case tests (empty inputs, invalid types, timeouts, permissions) and keep them green.

## 5. Prove it on the full check
- Run the project's typechecker and full test suite (or affected suite + integration tests).
- Report exact pass/fail counts and summarize what the new test guards against.
