---
name: fact-check-and-verify
description: "Audits drafts, reports, or external statements claim-by-claim against primary sources, flagging unverified numbers, outdated stats, and subtle distortions. Use when verifying facts, numbers, dates, or quotes before publishing or deciding."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "deep-research"
---

# Fact-check and verify

## 1. Extract every checkable claim
- Pull out every specific date, statistic, quote, version number, pricing figure, legal/policy requirement, and causal claim from the text.
- Ignore pure opinion unless it rests on an implied factual premise.

## 2. Trace back to primary sources
- Verify each claim against authoritative primary sources (official docs, specifications, source code, filings, primary announcements) rather than echoing blog summaries.
- Check whether numbers or policies have changed since the source was written.

## 3. Classify every claim clearly
- Label each item with one of four verdicts:
  - **Verified:** Confirmed by a current primary source (include link/date).
  - **Partially accurate / outdated:** Core idea right, but detail, scope, or date needs correction.
  - **Unverified:** No reliable primary source found (never invent confirmation).
  - **Contradicted:** Primary evidence shows the claim is false (show the exact correction).

## 4. Provide drop-in fixes
- Supply exact corrected wording for every inaccurate or outdated line so the owner can patch the draft immediately.
