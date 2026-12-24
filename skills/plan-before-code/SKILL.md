---
name: plan-before-code
description: "Turns an open-ended request into a concrete technical specification, affected file map, invariants, risks, and verification steps before modifying code. Use when starting a multi-file feature, refactor, or architecture change."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "engineering-superpowers"
---

# Plan before code

## 1. Clarify the goal and boundaries
- Restate the user's goal in 2–3 plain sentences.
- List explicit **in-scope** items and **out-of-scope / non-goals** so work does not drift.
- Surface any ambiguous decisions or trade-offs upfront before writing code.

## 2. Inspect the real codebase first
- Read the actual files, interfaces, routes, schemas, and existing tests that touch this area.
- Never guess function names, config shapes, or invariants—cite exact file paths and existing patterns.

## 3. Draft the change map
- Group changes by layer (data/schema, core logic, API/routes, UI, tests, docs/i18n).
- For each file, write one sentence explaining what changes and what existing behavior must remain unbroken.
- Note any data migrations, backward-compatibility constraints, or security/approval boundaries.

## 4. Define the verification plan
- Specify exact unit, integration, typecheck, and manual/live checks that prove the feature works end-to-end.
- Include at least one negative/edge-case test per new external input or state transition.

## 5. Sequence into reviewable steps
- Order steps so each leaves the repo buildable and testable.
- Present the concise plan and proceed once aligned.
