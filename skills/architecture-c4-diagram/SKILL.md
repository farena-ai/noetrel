---
name: architecture-c4-diagram
description: "Maps real codebases and systems into clean C4 Context, Container, and Component Mermaid diagrams grounded in actual modules and dependencies. Use when documenting architecture, onboarding engineers, or visualizing system boundaries."
license: MIT
metadata:
  "sara-version": "1"
  "sara-pack": "architecture-diagrams"
---

# Architecture & C4 diagram builder

## 1. Inspect the real system first
- Read entry points, service configs, package manifests, routes, and database/external client modules before drawing a single box.
- Never invent components or arrows that do not exist in the codebase or spec.

## 2. Choose the right zoom level
- **Context (L1):** Users, our system as one box, and external services/APIs.
- **Container (L2):** Web UI, API server, background workers, databases, caches, external MCP/AI providers.
- **Component (L3):** Key modules inside one service and their import/data-flow boundaries.

## 3. Keep the diagram scannable
- Limit each diagram to 6–14 nodes; group related elements into clear subgraphs (e.g. Browser, Server, Storage, External).
- Label every edge with the protocol or action (e.g. `HTTPS JSON`, `SQLite`, `MCP Streamable HTTP`, `OAuth 2.1 PKCE`).
- Quote node labels containing parentheses or special characters so Mermaid renders cleanly.

## 4. Verify accuracy and add a short legend
- Cross-check every node and arrow against real file paths or service names.
- Include a 4–6 bullet architectural walkthrough highlighting trust boundaries, state ownership, and failure isolation.
