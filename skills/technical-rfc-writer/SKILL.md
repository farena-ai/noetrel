---
name: technical-rfc-writer
description: "Drafts a crisp, decision-ready Architecture Decision Record (ADR) or Technical RFC covering context, non-goals, options, trade-offs, security, and rollout. Use when proposing a system design, API contract, or major technical decision."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "deep-research"
---

# Technical RFC / ADR writer

## 1. Context & problem statement
- Explain *why now* in 1 short paragraph: the user pain, operational risk, or scaling bottleneck being solved.
- Cite concrete metrics, incidents, or constraints grounding the problem.

## 2. Goals and explicit non-goals
- List 3–5 measurable **Goals** (what success looks like).
- List 3–5 **Non-goals** (what this design intentionally leaves out to stay focused).

## 3. Options considered
- Present at least 2–3 serious approaches (including "do nothing / minimal change" when relevant).
- Compare options honestly across complexity, performance, maintenance cost, reversibility, and failure modes.

## 4. Proposed design
- Detail the chosen architecture: data flow, interfaces/contracts, storage schema, error handling, and edge cases.
- Include a compact diagram (Mermaid) when multiple components interact.
- Address **Security & privacy**, **Observability**, **Backward compatibility**, and **Migration / rollback**.

## 5. Rollout plan & open questions
- Break delivery into verifiable milestones with clear exit criteria.
- List any unresolved decisions explicitly with owner and deadline so reviewers can unblock quickly.
