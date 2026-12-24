---
name: threat-model-stride
description: "Conducts a practical STRIDE threat model over a feature, integration, or architecture, ranking concrete attack scenarios and mitigations. Use when designing auth flows, third-party integrations, plugins, or agent tool permissions."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "security-devsecops"
---

# STRIDE threat model

## 1. Define assets and trust boundaries
- List what must be protected: credentials/tokens, user private data, host filesystem/shell, billing quotas, and safety guardrails.
- Sketch the data flow across trust boundaries (Browser ↔ Server ↔ Sandbox/Tools ↔ External APIs/LLMs).

## 2. Walk through STRIDE systematically
- **Spoofing:** Can an attacker impersonate a user, webhook sender, OAuth client, or peer agent?
- **Tampering:** Can payloads, cached files, downloaded packages, or tool arguments be modified in transit or at rest?
- **Repudiation:** Are sensitive changes, approvals, and sign-ins logged cleanly in an audit trail?
- **Information Disclosure:** Can secrets, cross-tenant data, or prompt contents leak via errors, logs, URLs, or model context?
- **Denial of Service:** Can unbounded uploads, zip bombs, infinite loops, or token-burn loops exhaust disk, CPU, or budget?
- **Elevation of Privilege:** Can prompt injection, untrusted skills/plugins, or member accounts trigger owner-only actions?

## 3. Rank threats and assign mitigations
- Produce a concise table: **Threat | STRIDE | Likelihood/Impact | Existing Control | Gap & Concrete Mitigation**.
- Prioritize architectural controls (sandboxing, least-privilege scopes, deterministic gates) over fragile prompt-only rules.
