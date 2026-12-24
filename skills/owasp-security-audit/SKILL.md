---
name: owasp-security-audit
description: "Audits application code against OWASP Top 10 and API Security risks including injection, broken access control, SSRF, XSS, path traversal, and secret exposure. Use when reviewing sensitive features, endpoints, or pull requests for security vulnerabilities."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "security-devsecops"
---

# OWASP security audit

## 1. Map attack surface and trust boundaries
- List all untrusted inputs: HTTP params/headers/bodies, webhooks, file uploads, zip archives, external URLs, MCP/tool outputs, and LLM-generated text.
- Identify privilege tiers (unauthenticated, member, owner, admin, background system).

## 2. Check high-impact vulnerability classes
- **Broken Access Control:** Does every route verify authentication, ownership, space/tenant isolation, and role checks before reading or mutating state?
- **Injection:** Are all SQL queries parameterized, shell commands argv-escaped (never concatenated into `sh -c`), and paths normalized against `..` traversal and symlinks?
- **SSRF & Egress:** Are user-supplied URLs validated against private/loopback/link-local IPs, redirects re-checked, and private-local mode respected?
- **XSS & CSP:** Is untrusted text rendered via `textContent` / escaped templates (never raw `innerHTML`) with strict CSP?
- **Secrets & Logging:** Are tokens/keys kept in encrypted vaults, redacted from logs/errors, and compared in constant time?

## 3. Report findings by severity
- For each finding, include: **Severity (Critical/High/Medium/Low)**, **File & line**, **Exploit scenario**, and **Exact minimal fix**.
- Distinguish confirmed vulnerabilities from defense-in-depth hardening suggestions.

## 4. Verify fixes with negative tests
- Write regression tests proving malicious inputs are rejected cleanly without leaking stack traces or secrets.
