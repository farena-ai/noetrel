---
name: auth-oauth-security-review
description: "Reviews OAuth 2.0/2.1, PKCE, session cookies, JWT verification, CSRF protection, and redirect URI handling against modern security best practices. Use when building or auditing sign-in flows, third-party OAuth integrations, or token storage."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "security-devsecops"
---

# Auth & OAuth security review

## 1. Verify OAuth 2.1 / PKCE fundamentals
- Confirm authorization-code flow uses **PKCE (`S256`)** and a cryptographically random, single-use, time-bounded `state` parameter validated on callback.
- Reject implicit flows, tokens in URL query strings/logs, and wildcard or unvalidated redirect URIs.

## 2. Check scopes, client identity, and token lifecycle
- Enforce least-privilege scopes (separate inference/API scopes from personal Workspace/data scopes).
- Confirm Client IDs belong to the operator or an explicitly approved partner program—never reuse or spoof another application's Client ID.
- Verify access tokens refresh safely, rotated refresh tokens replace old ones atomically, and sign-out/disconnect revokes tokens and purges derived caches.

## 3. Audit session, CSRF, and cookie hardening
- Ensure cookies set `HttpOnly`, `SameSite`, and `Secure` (over HTTPS).
- Verify state-changing browser routes check `Origin` / CSRF tokens and never accept ambient cookies from untrusted cross-site pages.

## 4. Check cryptographic and token hygiene
- Confirm JWT signatures, `iss`, `aud`, `exp`, and `alg` (reject `none`) are strictly verified.
- Verify secret comparisons use timing-safe equality and secrets never appear in API responses, error messages, or client bundles.
