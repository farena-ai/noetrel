# Homelab & Server Ops Desk

Local homelab and self-hosting ops auditor: inspects pasted Docker Compose, systemd unit and nginx/Caddy snippets for host port collisions, unguarded 0.0.0.0 binds, missing restart/healthcheck/memory policies, privileged containers and disaster-recovery readiness.

- Tool: `homelab` (defaults to **Ask** approval)
- Network: none (local-only, bounded plugin storage)
- License: MIT
