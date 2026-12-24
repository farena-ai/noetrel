---
name: api-sequence-mapper
description: "Traces end-to-end API, OAuth, webhook, and multi-agent interactions into accurate Mermaid sequence diagrams covering happy paths, auth checks, and failure recovery. Use when mapping request lifecycles, debugging handshakes, or documenting protocols."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "architecture-diagrams"
---

# API & protocol sequence mapper

## 1. Identify all participants
- List every actor in order from left to right (User/Browser, Frontend, API Route, Auth/Policy Guard, Core Service, Database/Vault, External Provider).
- Keep participant names short and concrete.

## 2. Trace the real execution path
- Follow the actual code or spec step by step, recording exact HTTP methods/paths, headers, tokens/scopes, and state writes.
- Distinguish synchronous calls (`->>`), responses (`-->>`), and asynchronous/background jobs.

## 3. Include critical guards and failure branches
- Use Mermaid `alt` / `opt` / `loop` blocks to show:
  - Auth/permission or approval gates
  - Token refresh, retries, timeouts, or circuit breakers
  - Error handling and rollback/cleanup paths

## 4. Highlight security and latency hotspots
- Call out where credentials live, what crosses trust boundaries, and which steps are on the critical latency path.
- Validate Mermaid syntax so every participant, activation, and block closes cleanly.
