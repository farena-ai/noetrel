---
name: docker-server-hardening
description: "Audits Dockerfiles, Compose files, reverse proxies, and Linux systemd services for pinned base digests, least-privilege users, minimal exposure, and safe restarts. Use when hardening containers, deployment scripts, or self-hosted servers."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "security-devsecops"
---

# Docker & Linux server hardening

## 1. Container image hygiene
- Pin base images to exact version + SHA-256 digest (never unpinned `:latest`).
- Use minimal runtime images (`-slim` / distroless), multi-stage builds, `--no-install-recommends`, and clean package caches in the same layer.
- Run application and tool processes as dedicated non-root users with minimal writable paths.

## 2. Runtime & Compose isolation
- Bind local-only services to `127.0.0.1` rather than `0.0.0.0` unless explicitly fronted by TLS/firewall.
- Drop unnecessary Linux capabilities, set `no-new-privileges:true`, define healthchecks, and never bake secrets into images or `ENV` defaults.

## 3. Host & systemd service hardening
- Keep environment/secret files `chmod 600` owned by root/service user and outside web roots.
- Enforce TLS/HTTPS (or private Tailscale) for remote access; verify reverse-proxy `Host` and WebSocket forwarding headers.

## 4. Verify safely without downtime
- Validate builds and healthchecks in an isolated test container or dry-run before restarting production services.
- Confirm backup & rollback path before applying host-level changes.
