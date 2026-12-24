---
name: paper-and-pdf-critique
description: "Breaks down research papers, technical whitepapers, and long PDFs into core claims, methodology, evidence quality, limitations, and practical applicability. Use when summarizing or evaluating a paper, specification, or long document."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "deep-research"
---

# Paper & PDF critique

## 1. Capture bibliographic basics
- State title, authors/organization, publication date, and the central thesis in 2 plain sentences.

## 2. Separate claims from evidence
- List the document's 3–5 main claims.
- Next to each claim, note the exact evidence offered (experiments, benchmarks, datasets, proofs, case studies, or mere assertion) and cite page/section numbers.

## 3. Audit methodology and assumptions
- Check sample sizes, baselines, evaluation metrics, hidden assumptions, and potential conflicts of interest or cherry-picked benchmarks.
- Note what was *not* tested (edge cases, latency/cost, real-world distribution shift, reproducibility).

## 4. Assess practical relevance
- Answer clearly: **What can we apply right now?**, **What looks promising but needs validation?**, and **What doesn't fit our constraints?**

## 5. Deliver a layered summary
- Provide: (a) 3-bullet TL;DR, (b) Key evidence & numbers table, (c) Strengths & limitations, and (d) Concrete follow-up questions or experiments.
