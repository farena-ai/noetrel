---
name: incident-postmortem
description: "Writes a thorough, blameless incident postmortem with UTC timeline, root-cause analysis (5 Whys), customer impact, detection gaps, and owned preventive actions. Use when writing a postmortem after an outage, bad deploy, security incident, or major regression."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "architecture-diagrams"
---

# Blameless incident postmortem

## 1. Summarize impact clearly
- Record exact start time, detection time, mitigation time, and full resolution time (all in UTC + local timezone).
- Quantify real user/system impact (affected endpoints, error rate, failed jobs, duration) honestly—no minimizing or guessing.

## 2. Reconstruct the factual timeline
- Build a chronological bullet list (or compact Mermaid flow) of trigger, alerts, investigations, mitigations, and verification checks with exact timestamps and commit/deploy SHAs.

## 3. Perform blameless root-cause analysis
- Focus on system gaps (missing tests, missing guardrails, unclear runbooks, silent failures), never blaming individuals.
- Trace **Trigger → Contributing factors → Root cause** (5 Whys) and separate *why it happened* from *why it wasn't caught earlier*.

## 4. Capture what went well and what didn't
- List 2–3 things that sped up recovery (backups, rollbacks, health checks, logs).
- List 2–3 concrete gaps in alerting, testing, or deployment safety.

## 5. Define tracked preventive actions
- Every action item needs a concrete deliverable (regression test, pre-deploy check, alert, circuit breaker), priority (**P0/P1/P2**), and verification criterion.
