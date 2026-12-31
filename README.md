<p align="center">
  <b>English</b> ·
  <a href="README.es.md">Español</a> ·
  <a href="README.fr.md">Français</a> ·
  <a href="README.de.md">Deutsch</a> ·
  <a href="README.pt-BR.md">Português (Brasil)</a> ·
  <a href="README.it.md">Italiano</a>
</p>

<p align="center">
  <a href="https://github.com/farena-ai/noetrel">
    <picture>
      <source media="(max-width: 600px)" srcset="docs/images/brand/noetrel-hero-4.5.jpg">
      <img src="docs/images/brand/sara-hero.webp" alt="Noetrel: self-hosted AI companion and agent harness" width="100%">
    </picture>
  </a>
</p>

<h3 align="center">One self-hosted AI harness for every model you own — built to execute real engineering work, verify what actually ran, and stay with you across every device.</h3>

<p align="center">
  Run local models (Ollama, vLLM, llama.cpp), cloud APIs, or the Claude, ChatGPT, and Grok plans you already pay for — with <b>open budgets by default</b>, <b>sandboxed tool approvals</b>, <b>durable checkpoints</b>, and an optional companion personality you can tune or switch off in one click.
</p>

<p align="center">
  <a href="https://github.com/farena-ai/noetrel/releases/latest"><img src="https://img.shields.io/badge/Download%20latest-7C5CFC?style=for-the-badge&logo=github&logoColor=white" alt="Download latest"></a>
  <a href="docs/INSTALL.md"><img src="https://img.shields.io/badge/Install%20guide-1F6F78?style=for-the-badge&logo=docker&logoColor=white" alt="Install guide"></a>
  <a href="https://github.com/farena-ai/noetrel"><img src="https://img.shields.io/badge/%E2%98%85%20Star%20on%20GitHub-B4690E?style=for-the-badge" alt="★ Star on GitHub"></a>
  <a href="https://noetrel.com"><img src="https://img.shields.io/badge/noetrel.com-2B314A?style=for-the-badge" alt="noetrel.com"></a>
</p>

<p align="center">
  <a href="https://github.com/farena-ai/noetrel/releases/latest"><img src="https://img.shields.io/github/v/release/farena-ai/noetrel?label=release&color=7C5CFC" alt="Latest release"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3B82F6" alt="MIT License"></a>
  <a href="docs/INSTALL.md"><img src="https://img.shields.io/badge/platforms-Linux%20%C2%B7%20Docker%20%C2%B7%20Windows%20%C2%B7%20macOS%20%C2%B7%20Android%20%C2%B7%20iOS-2B314A" alt="Platforms"></a>
  <a href="docs/INSTALL.md"><img src="https://img.shields.io/badge/ghcr.io-amd64%20%7C%20arm64-1F6F78" alt="GHCR multi-arch"></a>
</p>

<p align="center">
  <sub>100% Free &amp; Open Source (MIT) · Self-Hosted · Zero Bundled Credentials · Bring Your Own Models (<a href="docs/COSTS.md">what it costs</a>)</sub>
</p>

```sh
# Try Noetrel with Docker (amd64 & arm64):
git clone https://github.com/farena-ai/noetrel && cd noetrel && sudo docker compose up -d
```

> **Status:** 9.4.2 — **The Living Personal AI OS + Shared Discord Polish & Reliability** · Catches trailing human-to-human Discord addressing (even with `LOL` or emojis), keeps cross-speaker grounding cleanly in system instructions so local models never echo tags, fixes casual `"I dropped it"` false-positive attachment retries, propagates room photo descriptions into owner context, and keeps local room summaries fresh all day. [See what changed](#whats-new)
>
> See the [latest release](https://github.com/farena-ai/noetrel/releases/latest) for available installers and signing details. [Android](https://play.google.com/store/apps/details?id=com.backstagecoding.sara) · [iPhone](docs/PHONE.md).

<p align="center">
  <a href="docs/FOR_CODERS.md"><img src="https://img.shields.io/badge/I%27m%20here%20for%20the%20coding%20harness-6E4BD8?style=for-the-badge" alt="I'm here for the coding harness" height="34"></a>
  <a href="docs/START_HERE.md"><img src="https://img.shields.io/badge/I%27m%20here%20for%20a%20companion-B4436C?style=for-the-badge" alt="I'm here for a companion" height="34"></a>
</p>

<sub>**Transparency & Privacy:** Your companion is AI — read the [disclosures](docs/DISCLOSURES.md) before using or sharing it. Private local mode keeps all model calls on your hardware; cloud providers receive only what you route to them ([privacy](docs/PRIVACY.md)). Deploying for a team? Use the [separate business setup](docs/BUSINESS_OPERATIONS.md) with passkeys, roles, and shared workspaces.</sub>

---

## Why Engineers & Power Users Pick Noetrel

Give a coding task its own conversation and workspace. See which files changed, inspect the commands that ran, and decide when to approve the next action. Use the same server for projects, reminders, documents and personal conversations.

<p align="center">
  <img src="docs/images/brand/noetrel-harness-arch.jpg" alt="Noetrel Harness Architecture: Any Model (Local Ollama/vLLM, Cloud APIs, Pro Subscriptions) -> Noetrel Harness (Sandboxed Shell & Git, Verified Run Receipts, Durable Checkpoints, Memory & Approvals) -> Everywhere (Web, Windows & Mac, Phone, Discord & Telegram, VS Code, CLI & MCP)" width="100%">
</p>

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>🔌 Bring Every Model — Including Subscriptions</h4>
      Route tasks across local <b>Ollama / vLLM / llama.cpp</b>, cloud APIs (<b>OpenAI, Anthropic, xAI, OpenRouter</b>), or existing <b>Claude Pro/Max, ChatGPT, SuperGrok, and Ollama Cloud</b> plans. Includes live top-bar quota indicators, per-role model routing, and a built-in <b>Model Performance Scorecard</b>.
    </td>
    <td width="50%" valign="top">
      <h4>✅ Review the evidence</h4>
      Review the diff, command output and exit status together. Check tool permissions and sandbox availability before running commands. Keep work separate with a task worktree.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>⚡ Built for Long, Uninterrupted Jobs</h4>
      <b>Turn budgets are wide open by default</b> (enforced only when you set a cap). Automatic <b>mid-turn context compression</b>, <b>SQLite durable turn checkpoints</b> for resuming interrupted runs, background jobs, SSH server access, and multi-agent helper teams (<code>plan → build → test → review</code>).
    </td>
    <td width="50%" valign="top">
      <h4>🖥️ Coding workspace</h4>
      Open <b>Coding workspace</b> to switch tasks, check Git changes and jump to a failing line. Review approvals and restore previews in the full Workbench.
    </td>
  </tr>
  <tr>
    <td width="50%" valign="top">
      <h4>🧠 Companion Mode — Or Pure Work Harness</h4>
      Keep a realistic, customizable companion (Sara by default, or any name) with inspectable memory, voice/video calls, moving video loops, planner, calendar, and a ComfyUI media studio — or flip one switch to run Noetrel as a pure, no-persona engineering assistant.
    </td>
    <td width="50%" valign="top">
      <h4>🛡️ Signed Add-Ons, Privacy &amp; Fleet Ops</h4>
      39 signed plugins, skills, and MCP servers in the built-in Store (all default-off and reviewed before enabling). Manage multiple servers with <code>noetrel fleet status</code> and <code>noetrel fleet update</code>. Ships with zero credentials and an always-on safety layer.
    </td>
  </tr>
</table>

### A tour of the interface

<p align="center">
  <img src="docs/images/brand/noetrel-workstation-4.5.jpg" alt="Noetrel 4.5 Workstation Preview: Navigation sidebar, verified coding timeline with Tests Passed badge and inline Allow/Deny approval card, and slide-over Artifact Preview pane" width="100%">
  <br>
  <sub><b>Noetrel 4.5 Workstation:</b> verified coding timeline, inline tool approvals, and the slide-over Artifact &amp; Code Preview pane.</sub>
</p>

Real screenshots captured from a clean test server ([full visual tour →](docs/FEATURES.md)):

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/v3-chat-dark.webp" alt="Companion chat in dark mode with live status strip, to-do and reminder cards, and At a glance panel" width="440"><br>
      <sub><b>Chat &amp; At a Glance:</b> live status strip, cards, memory map, and active runs</sub>
    </td>
    <td width="50%" align="center"><img src="docs/screenshots/v3-chat-light.webp" alt="Light theme with chat messages, sidebar and conversation controls" width="420"><br><sub>1-click Light / Dark mode</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/v3-coding.webp" alt="Coding project chat: reads parser and tests, edits code, runs 6/6 passing tests, offers to commit" width="440"><br>
      <sub><b>Coding Projects:</b> reads files, edits, runs tests, and proves what changed</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/v3-approval.webp" alt="Inline approval card for a git commit with Allow, Always allow this tool, and Deny" width="440"><br>
      <sub><b>Sandboxed Approvals:</b> <i>Allow</i>, <i>Always allow this tool</i>, or <i>Deny</i> inline</sub>
    </td>
  </tr>
</table>

<details>
<summary><b>More screenshots</b> · Launcher, settings, media, add-ons and daily planning</summary>


<table>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/v3-launcher.webp" alt="Ctrl+K command launcher showing destinations and actions" width="420"><br><sub><code>Ctrl+K</code> launcher for chats, settings &amp; actions</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/v3-settings.webp" alt="All settings grouped by category with navigation breadcrumbs" width="420"><br><sub><i>All settings</i> grouped cleanly with breadcrumbs</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/v3-appearance.webp" alt="Appearance page with 9 palettes and custom accent colors" width="420"><br><sub>9 themes, custom accents &amp; live preview</sub></td>
    <td width="50%" align="center"><img src="docs/screenshots/v3-pictures.webp" alt="Pictures from her via Grok, OpenAI, or ComfyUI" width="420"><br><sub>Image &amp; video studio (Grok, OpenAI, ComfyUI)</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%" align="center">
      <img src="docs/screenshots/v3-addons.webp" alt="Signed Noetrel Store with Weather alerts, Focus, ComfyUI, and Webhook notes add-ons" width="440"><br>
      <sub><b>Signed Add-Ons Store:</b> 39 plugins, skills &amp; MCP servers — nothing turns on by itself</sub>
    </td>
    <td width="50%" align="center">
      <img src="docs/screenshots/v3-today.webp" alt="Today home screen with morning briefing, mood, What's next, approvals, and routines" width="440"><br>
      <sub><b>Today Dashboard:</b> daily briefing, What's next, approvals, and routines</sub>
    </td>
  </tr>
</table>

<table>
  <tr>
    <td width="50%" align="center"><img src="docs/screenshots/v3-planner.webp" alt="Planner with To-do, Board, Reminders, Notes, and Routines" width="420"><br><sub>Planner, Kanban board, calendar &amp; routines</sub></td>
    <td width="50%" align="center">
      <img src="docs/screenshots/v3-phone.webp" alt="Mobile chat and Today view side by side on a phone" width="440"><br>
      <sub><b>Everywhere You Are:</b> Android app, iPhone PWA, Windows, macOS, VS Code &amp; CLI</sub>
    </td>
  </tr>
</table>

</details>

### For company

<details>
<summary><b>✨ Companion, Planner, Media &amp; Daily Life</b></summary>

| Area | What you get |
|---|---|
| **Companion &amp; Memory** | Any name, pronouns, look, and personality dials (or toggle Companion Mode off for a pure work assistant). Inspect, edit, or forget any memory; import history from ChatGPT, Claude, Character.AI, SillyTavern, Replika, Nomi, Kindroid, Hermes Agent, or OpenClaw. [Start here](docs/START_HERE.md) · [Import](docs/IMPORT.md) |
| **Voice, Video &amp; Live Avatars** | Interruptible voice calls, video calls with animated loops (ComfyUI or Grok Imagine), `"Hey Sara"` hands-free wake word on Windows, and Alexa / Google Home / Android Assistant support. [Video calls](docs/VIDEO_CALLS.md) · [Hey Sara](docs/HEY_SARA.md) |
| **Today, Planner &amp; Tickers** | Unified Today dashboard, Kanban board, calendar with `.ics` export, visual routine templates, file/log watches, and live Stocks/Crypto/Sports/News tickers with 1-click **Ask about this**. [Today](docs/TODAY.md) · [Routines](docs/ROUTINES.md) |
| **Big Documents &amp; Library** | Read and cite 500–1,000 page PDFs (including scans), Word, Excel, PowerPoint, EPUBs, and web pages with exact document and page references. [Library](docs/LIBRARY.md) |
| **Everywhere &amp; Household** | Web PWA, Windows, macOS, [Android](https://play.google.com/store/apps/details?id=com.backstagecoding.sara), iPhone, Telegram, Discord, Signal, Email, Home Assistant, Household multi-user isolation, and separate Business workspaces. [Phone](docs/PHONE.md) · [Household](docs/HOUSEHOLD.md) |

</details>

### For coding

<details open>
<summary><b>🛠️ Coding, DevOps &amp; Agent Harness</b></summary>

| Area | What you get |
|---|---|
| **Coding Projects & Sandboxes** | Per-project workspace with files, shell, git, live browser previews, and **Workspace Git Awareness**. Risky commands can test in a sandbox copy first; inline approvals support *Allow*, *Always allow this tool*, and *Deny*. [For coders](docs/FOR_CODERS.md) |
| **Reviewing work** | Check command output, file changes and test results before you accept a patch. Prior checks may describe an older version of the code. [Goals](docs/GOALS.md) · [Checks](docs/CHECKS.md) |
| **Uninterrupted Long Runs** | Wide-open turn budgets by default, automatic mid-turn context folding, **SQLite durable turn checkpoints**, background jobs, helper teams (`plan → build → test → review`), and remote servers over SSH. [SSH](docs/SSH.md) |
| **In Your Existing Tools** | GitHub integration, `sara-chat` terminal CLI, VS Code side panel (`.vsix`), MCP server for Claude Code &amp; Cursor, and an OpenAI-compatible API endpoint. [Clients](docs/clients.md) · [Other apps](docs/OTHER_APPS.md) |
| **Multi-Instance Fleet Ops** | Built-in `noetrel fleet status` and `noetrel fleet update` CLI commands, fast `--no-workspaces` pre-update backups with auto-rollback, and `noetrel doctor` diagnostics. [Operations](docs/OPERATIONS.md) |

</details>

### For both

Switch between companion and coding conversations from the sidebar. Keep shared projects in a [separate business installation](docs/BUSINESS_OPERATIONS.md).

---

## Start here

### I just installed it, now what?

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>✨ I'm here for a companion</h4>
      <img src="docs/screenshots/first-run.webp" alt="First run setup screen choosing Company, Coding, or Both" width="100%">
      <ol>
        <li>Sign in with your setup code and pick <b>Company</b> or <b>Both</b>.</li>
        <li>Connect a local or cloud model — Noetrel checks that it answers (<i>Connected ✓</i>).</li>
        <li>Tap <b>Plan my day</b> or just say hello. Shape personality with simple dials.</li>
        <li>Pair your phone by QR code and set up morning briefings (<a href="docs/START_HERE.md">start here →</a>).</li>
      </ol>
    </td>
  </tr>
</table>

### I'm here to code

<table>
  <tr>
    <td width="50%" valign="top">
      <h4>🛠️ I'm here to code</h4>
      <img src="docs/screenshots/connect-brain.webp" alt="Connect a brain setup screen showing Ollama, cloud APIs, and Pro subscriptions" width="100%">
      <ol>
        <li>Pick <b>Coding</b> during setup and connect Ollama, an API key, or your Claude/ChatGPT/Grok plan.</li>
        <li>Click <b>+ New → Project</b> to attach a workspace with files, shell, and git.</li>
        <li>Open <b>Coding workspace</b>, choose the project, and start a task. Review changes, checks and previews before committing.</li>
        <li>Wire in VS Code, <code>sara-chat</code>, GitHub, or MCP (<a href="docs/FOR_CODERS.md">coder walkthrough →</a>).</li>
      </ol>
    </td>
  </tr>
</table>

---

## How-To Videos

Short walkthroughs recorded on a clean local-model server ([full playlist →](https://www.youtube.com/playlist?list=PLGtrs9BqXtM8)):

<table>
  <tr>
    <td align="center" width="25%"><a href="https://www.youtube.com/watch?v=DTAIW75y7i4&list=PLGtrs9BqXtM8&index=1"><img src="https://i.ytimg.com/vi/DTAIW75y7i4/mqdefault.jpg" alt="Set up Noetrel" width="200"></a><br><sub>Quick setup</sub></td>
    <td align="center" width="25%"><a href="https://www.youtube.com/watch?v=_X69x9E3W_k&list=PLGtrs9BqXtM8&index=2"><img src="https://i.ytimg.com/vi/_X69x9E3W_k/mqdefault.jpg" alt="Memory and people cards" width="200"></a><br><sub>Memory &amp; people cards</sub></td>
    <td align="center" width="25%"><a href="https://www.youtube.com/watch?v=wrvNcHkc9O4&list=PLGtrs9BqXtM8&index=3"><img src="https://i.ytimg.com/vi/wrvNcHkc9O4/mqdefault.jpg" alt="The board" width="200"></a><br><sub>Planner &amp; board</sub></td>
    <td align="center" width="25%"><a href="https://www.youtube.com/watch?v=7i48NiAq-jw&list=PLGtrs9BqXtM8&index=4"><img src="https://i.ytimg.com/vi/7i48NiAq-jw/mqdefault.jpg" alt="Coding with Noetrel" width="200"></a><br><sub>Coding harness</sub></td>
  </tr>
</table>

---

## What's New

- **9.4.2** · Shared Discord addressing, zero-echo grounding, receipt honesty & room photo context: trailing human vocatives (`...Scott LOL`) step back cleanly, owner-handle grounding prevents mix-ups, cross-speaker cues stay out of assistant text, casual `"I dropped it"` no longer causes phantom double-posts, room photo descriptions reach owner turns, and local summaries run all day.
- **9.0.1** · Shared Discord multi-speaker grounding fix: distinct account labeling for mirrored owner turns, addressee tagging on cross-speaker assistant replies, explicit speaker-switch handoffs with echo stripping, named partner Speaker Grounding, and exact speaker names in room summaries.
- **9.0.0** · The Living Personal AI OS: Live Glass Brain & Always-On Subconscious stream (salience-gated knocking honoring Focus/Gaming holds), Genesis self-forging zero-network sandboxed live personal apps with in-place mutation, pop-out Desk Presence Window, Spatial Memory Palace with 1-click Counterfactual Time Machine forking, and Zero-Trust Ed25519 Federated Houses.

<!-- sara:recent-releases:start -->

Recent releases · 24 December 2026. [Full changelog](CHANGELOG.md) · [All downloads](https://github.com/farena-ai/noetrel/releases).

| Release | What changed for you |
|---|---|
| **[9.4.2](https://github.com/farena-ai/noetrel/releases/tag/v9.4.2)** | Automatic remote ComfyUI GPU sync across all companions (auto-provisioning `comfyui-mcp` + catalog entry), universal checkpoint + UNET/GGUF model discovery & auto-wiring (Flux, SDXL, Krea2, Qwen Image, Moss, SD3), per-companion Look Model / Workflow / LoRA selector with photo prompt & sampler tuning, shared Discord expression/convictions & meme-aware vision fixes, plus per-agent encrypted backup/restore and operational workflow preservation. |
| **[9.0.1](https://github.com/farena-ai/noetrel/releases/tag/v9.0.1)** | Shared Discord multi-speaker grounding fix: mirrored owner turns are tagged as a distinct account instead of unverified, prior assistant replies name who they addressed, speaker switches carry an explicit handoff marker (with echo cleanup), partner Discord turns get named Speaker Grounding, and rolling room summaries use exact speaker names instead of `"the user"`. |
| **[9.0.0](https://github.com/farena-ai/noetrel/releases/tag/v9.0.0)** | The Living Personal AI OS: Always-On Subconscious attention stream & Live Glass Brain neural/Compute Mesh map (honoring Focus/Gaming holds), Genesis self-forging sandboxed personal micro-apps with persistent local KV storage and live mutation, pop-out Desk Presence Window, Spatial Memory Palace with 1-click Counterfactual Time Machine forking, and Zero-Trust Ed25519 Federated Houses. |
| **[8.5.0](https://github.com/farena-ai/noetrel/releases/tag/v8.5.0)** | Portable Soul Auto-Calibration, Live Desk Co-Presence 2.0 & Autonomous House 2.0: automated 3-probe Voice Fidelity calibration that synthesizes compact per-model Voice Adapters (plus SHA-256 Soul Bundle export/import), activity-aware Gaming/Coding/Trading/Media screen delta co-presence (zero tokens on static frames) with hands-free Car/Voice Call mode, and circadian companion energy rhythms with divergent Shared Activities. |
| **[8.4.0](https://github.com/farena-ai/noetrel/releases/tag/v8.4.0)** | Multi-Node Compute Mesh, Two-Tier Factory & Overnight Realism Coach: live GPU node probing (`5090`, `GB10`, Ollama, Mac) showing warm VRAM models, concurrency, latency, tokens/sec and 7-day USD saved; Two-Tier missions pairing Frontier Architect specs with local GPU worker execution and QA; plus an offline 0–100 Realism Coach with 1-click tuning fixes and a privacy-walled autobiographical Life Timeline. |
| **[8.3.3](https://github.com/farena-ai/noetrel/releases/tag/v8.3.3)** | Human-realism Discord presence: handle-stem & imperative addressing (`Scott6897` → `Scott`) lets human-to-human exchanges flow naturally without interruption, owner vs guest speaker grounding stops shared-room mix-ups, internal fallback notices stay in owner DMs instead of public rooms, casual replies match short texting energy (no memory checklists, recycled jokes or helpdesk offers), and deterministic peer-echo suppression eliminates parroted double replies. |
| **[8.3.2](https://github.com/farena-ai/noetrel/releases/tag/v8.3.2)** | Discord continuity & multi-model solidity: eliminates web-only restate stalls and unsolicited Project Brief chatter in casual Discord/Telegram channels, keeps Discord aligned with your modifiable app and companion models across shared rooms without mirroring error lines, raises the multi-companion handoff window to 35s for local GPU/GB10 pacing, stops casual first-person remarks from hijacking the Research route, and rescues hard provider/model errors onto a proven healthy model when no fallback is configured. |
| **[8.3.1](https://github.com/farena-ai/noetrel/releases/tag/v8.3.1)** | Between-Us Hangouts & Pulse & Web polish: autonomous hangouts now get descriptive titles of what actually happened plus crisp 1–2 sentence synopses across Between-Us Hangout cards, the transcript reader header, the Pulse & Web digest and a clickable Latest Hangout bar under the Relationship Web; rooms that went sexually explicit are marked with a bold red **E** badge (including enriched existing rooms) while keeping casual swearing unmarked and honoring `"Don't spoil me"` shields. |
| **[8.3.0](https://github.com/farena-ai/noetrel/releases/tag/v8.3.0)** | Seven Flagship Native Power Plugins: ships seven original, local-first, MIT-licensed workflow plugins in Settings → Skills & tools → Plugins → Local workflow candidates — Deep Research Workbench (`research`: multi-source claims, contradiction audit, confidence scoring & cited Markdown briefs), Trace & Observability Inspector (`trace`: local LLM/tool spans, p50/p95 latencies, cost tracking, bottlenecks & OTLP JSON export), Diagram Studio (`diagram`: Mermaid C4/flowchart/sequence/state/ERD validation, versioning & diffs), Workspace Hygiene Doctor (`hygiene`: dry-run cache bloat & duplicate skill/note audits), Meeting Action Extractor (`actions`: decisions, owners, due dates & HITL follow-up drafts), Social & Content Publisher (`compose`: HITL-safe multi-platform thread splitting) and Subscription & Bill Drift Radar (`radar`: price-hike & overlap alerts), each in 5 languages with zero unapproved network/fs/model access and explicit `Ask` approvals. |
| **[8.2.0](https://github.com/farena-ai/noetrel/releases/tag/v8.2.0)** | Noetrel Skill Superpowers, 27-Server MCP Catalog & Safe External Skill Importer: expands built-in MIT AgentSkills from 6 to 30 across 5 one-click curated packs (Engineering Superpowers, Deep Research & Synthesis, Architecture & Diagrams, Security & DevSecOps, Founder/Creator/Daily Ops), expands the 1-click MCP catalog to 27 pinned sandboxed servers (Context7, Chrome DevTools, draw.io, DBHub, Firecrawl, Tavily, Qdrant, Blender, Linear, Notion, Stripe, Cloudflare Docs, Sentry, Figma, Vercel), and adds direct HTTPS / GitHub `blob/.../SKILL.md` URL importing with a deep static security scanner (pipe-to-shell RCE, destructive wipes, obfuscated eval, prompt injection & secret exfiltration) surfaced on the review card. |
| **[8.1.0](https://github.com/farena-ai/noetrel/releases/tag/v8.1.0)** | Google Gemini subscriptions & Google Workspace MCP compliance (Feb 1, 2027 ready): connect personal Free, Google AI Pro or AI Ultra plans via official unmodified `@google/gemini-cli` with tool isolation behind Noetrel's MCP bridge, built-in Google AI Studio API preset (1M context) and partner-ready AI Ultra 3P inference-only OAuth PKCE; provision Google's official Gmail, Calendar and Drive remote MCP servers (with optional `/mcp/v1self`), AI-powered agent OAuth client setup, dual-mode transition with one-click upgrade from legacy REST, automatic ≤ 30-day retention enforcement across hourly retention and Inbox Helper sweeps, purge-on-disconnect, and live visibility in Doctor, Safety check-up, inline help and the Guided Setup Hub. |
| **[8.0.1](https://github.com/farena-ai/noetrel/releases/tag/v8.0.1)** | Precision minor-safety calibration for Discord, group rooms and everyday conversation: replaces bare profanity matching with explicit sexual-usage detection, expands non-sexual exclusions (idioms, tech terms, musical keys, object/game ages, past childhood anecdotes), eliminates cascading Discord complaint/refusal-quote loops and companion self-blocks, and sharpens the optional safety classifier so `MINOR_SEXUAL` triggers only on serious, direct, explicit violations while keeping genuine protection strictly hard-blocked everywhere. |
| **[8.0.0](https://github.com/farena-ai/noetrel/releases/tag/v8.0.0)** | Premier UI & Guided Setup overhaul: unified left dock (distinct Quick Controls vs. Settings, labeled Workspace Mode popover, live Setup & Guides progress ring, expanded Quick Create), re-classified Settings (`What Sara knows` under Companion, clear rail sub-dividers, Companion settings diff), sticky sub-tabs across the 7 densest mega-pages (Discord, Voice, Relationship, Devices, My details, Phone, Policy), 3-band Readiness Control Center & Intent Action Cards in Search, 6 interactive live-verified guided walkthroughs with contextual Guide me banners, and a full-bleed Living Community workspace with a 3-section navigation rail. |
| **[7.18.0](https://github.com/farena-ai/noetrel/releases/tag/v7.18.0)** | Multi-companion Discord Voice Broker with speaker-attributed voice memory, voice-to-text continuity and streaming sentence-chunked TTS, two-companion Morning House Podcast in distinct voices, Autonomous NPC Guest Lab & Timeline Forking with Inner Mind diffs, Companion Genesis Studio (6 contrasting archetypes with Organic Arrival) & asymmetric gossip physics, zero-token-delta Live Watch Party, Living Visual Identity mood/wardrobe presence & candid planner, Adversarial Engineering War Room (Architect, Builder & Ruthless QA Breaker), Ambient Presence with Stream Deck triggers and a beginner-friendly [First-Time Setup Guide](docs/FIRST_TIME_SETUP.md). |
| **[7.17.0](https://github.com/farena-ai/noetrel/releases/tag/v7.17.0)** | Persistent per-person Discord/Telegram social memory with one-way owner privacy isolation and a deterministic per-person social & intimacy boundary matrix (`stranger`–`intimate`), public YouTube transcripts/chapters and FFmpeg video storyboard contact sheets, in-process multi-companion Discord social broker with reactions/`(pass)`, opt-in native Discord voice channel presence (Node 24 AES-256-GCM RTP + FFmpeg libopus), cross-life social carryover, natural quiet-hour-safe follow-through check-ins, owner-only Turn Inspector ("Why?"), and harness-wide scroll preservation across Today, Inbox, People and Living Community. |
| **[7.16.2](https://github.com/farena-ai/noetrel/releases/tag/v7.16.2)** | Safe universal public link, embed, GIF, image, video, audio and PDF perception across Discord, Telegram and linked group rooms (shortlink redirect following, OpenGraph/JSON-LD/article excerpts, YouTube/TikTok/Vimeo/X/Reddit/Spotify oEmbed, Klipy/Tenor/Giphy animated clips, full Discord embed card text, extensionless verified CDN proxies and replied-to link inheritance) plus the `parse5` 8.1.1 security patch (CVE-2026-133245). |
| **[7.16.1](https://github.com/farena-ai/noetrel/releases/tag/v7.16.1)** | Full owner-group realism in local web rooms (personal voice, owner bond, secret-filtered story arcs, shared lore, time-of-day life and cross-channel working mind), room-wide anti-mirroring and loop-breaking pacing, addressed-first turns, fairer banter, bare `inner_thought:` stripping, persistent multi-companion Mind X-Ray on reload, casual banter claim-check relief and automatic Relationship Graph deduplication. |
| **[7.16.0](https://github.com/farena-ai/noetrel/releases/tag/v7.16.0)** | Per-provider circuit-breaker failover and live health pills, live Accent Color Changer across ambient aura/swatches/Classic/Custom, left-rail Living Community & Quick Create (`+`) shortcuts, real Vision Screen Co-Pilot JPEG capture, Jump Into Hangout, 3-way Noticeboard voting, versioned sandbox projects, background Co-Dev Studio review cards, searchable Mind Inspector, and safety/privacy audit hardening. |
| **[7.15.1](https://github.com/farena-ai/noetrel/releases/tag/v7.15.1)** | Live per-provider model picker and test button in Community Guardrails, full companion own-memory/People hydration and evolution write-back across hangouts, Council & Director rooms, split Hangout Reader with 1024-token headroom and in-place Continue (+4 turns), calibrated relationship impressions/drives and reliable IPv4 Telegram bridge startup. |
| **[7.15.0](https://github.com/farena-ai/noetrel/releases/tag/v7.15.0)** | One-on-one guest persona chats ("Speak as someone else"), Room Director mode with Mind X-Ray, Continuous Inner Mind & Relationship Graph, Multi-Companion Co-Dev Work Studios, Blinded Council and opt-in Living Companion Community (Glass House) with dedicated model and daily budget caps. |
| **[7.14.3](https://github.com/farena-ai/noetrel/releases/tag/v7.14.3)** | Reduced false-positive safety blocks on casual profanity, warning complaints and verbose safety-model explanations while keeping hard protection for minors intact. |
| **[7.14.2](https://github.com/farena-ai/noetrel/releases/tag/v7.14.2)** | Loyalty configuration hardened with internal features. |
| **[7.14.1](https://github.com/farena-ai/noetrel/releases/tag/v7.14.1)** | Room-scoped conversation pacing and mood cues in Discord server channels and multi-companion group chats (zero private leakage), work-channel continuity, bridge multi-beat texting and shared-scene isolation. |
| **[7.14.0](https://github.com/farena-ai/noetrel/releases/tag/v7.14.0)** | Per-companion natural conversation flow, living story arcs, salience-weighted associative memory, shared callbacks, implicit mood reading, cross-channel continuity and voice barge-in/pause sensing. |
| **[7.13.0](https://github.com/farena-ai/noetrel/releases/tag/v7.13.0)** | Per-agent isolation for companion settings, owner-only Workflows and timing controls, and a cleaner Settings panel with a persistent companion switcher, scope badges and filters. |
| **[7.12.7](https://github.com/farena-ai/noetrel/releases/tag/v7.12.7)** | Expired warnings are excluded when the timer runs. Review reminders, mentions and owner alerts without sending messages. |
| **[7.12.6](https://github.com/farena-ai/noetrel/releases/tag/v7.12.6)** | Feed reviews now respect provider retry times across restarts. Space requests by provider and keep each agent’s history separate. |
| **[7.12.5](https://github.com/farena-ai/noetrel/releases/tag/v7.12.5)** | One expired headline no longer hides fresh stories in the same batch. Review supplemental stories separately and see how many expired. |
| **[7.12.4](https://github.com/farena-ai/noetrel/releases/tag/v7.12.4)** | Timer reports now distinguish delayed finishes from changes in scheduled times. Review alternative headlines privately while keeping unavailable sources visible. |
| **[7.12.3](https://github.com/farena-ai/noetrel/releases/tag/v7.12.3)** | Agent timers can wake at the selected second and avoid accumulating delays. Review saved summaries and decide on each proposed change separately. |
| **[7.12.2](https://github.com/farena-ai/noetrel/releases/tag/v7.12.2)** | Local speech recognition checks clipped repeats more carefully. Review agent summaries, proposed changes and timer drift offline. |
| **[7.12.1](https://github.com/farena-ai/noetrel/releases/tag/v7.12.1)** | Short local recordings get a clearer start. Review unverified alerts separately and keep event caches scoped. |
| **[7.12.0](https://github.com/farena-ai/noetrel/releases/tag/v7.12.0)** | Choose when each agent checks for due workflows. Keep other agents on their existing schedules. |
| **[7.11.0](https://github.com/farena-ai/noetrel/releases/tag/v7.11.0)** | Check which scheduled jobs actually ran during a rehearsal. Keep incomplete sources on hold without losing your place. |
| **[7.10.0](https://github.com/farena-ai/noetrel/releases/tag/v7.10.0)** | Find exact matches in an agent’s memories first. Review historical records and test workflows offline. |
| **[7.9.0](https://github.com/farena-ai/noetrel/releases/tag/v7.9.0)** | Keep selected memories in private chats. Check each agent’s style and scheduled work offline. |
| **[7.8.0](https://github.com/farena-ai/noetrel/releases/tag/v7.8.0)** | Check which memories reach each agent. Test scheduled work without sending messages. |
| **[7.7.0](https://github.com/farena-ai/noetrel/releases/tag/v7.7.0)** | See why a memory is on hold. Check for missed or duplicate jobs. |
| **[7.6.0](https://github.com/farena-ai/noetrel/releases/tag/v7.6.0)** | Compare memories with the original conversation. Check workflow results before a move. |
| **[7.5.0](https://github.com/farena-ai/noetrel/releases/tag/v7.5.0)** | Review missing sources for past memories. Rehearse scheduled jobs without sending messages. |
| **[7.4.0](https://github.com/farena-ai/noetrel/releases/tag/v7.4.0)** | Corrections now follow linked memories. Review uncertain deliveries before sending again. |
| **[7.3.1](https://github.com/farena-ai/noetrel/releases/tag/v7.3.1)** | Voice calls can find and read your library PDFs. Search PDF text while scanned pages wait for approval. |
| **[7.3.0](https://github.com/farena-ai/noetrel/releases/tag/v7.3.0)** | Quarantined facts stay out of imported memories. Review which summaries a companion can use in each chat. |
| **[7.1.1](https://github.com/farena-ai/noetrel/releases/tag/v7.1.1)** | See Discord GIFs and images when responding to a post. Ask about a GIF by replying to it or referring to a recent post. |
| **[7.1.0](https://github.com/farena-ai/noetrel/releases/tag/v7.1.0)** | Rehearse a companion migration offline and review what stays archived. Keep messages for missing companions from reaching another agent. |
| **[6.12.2](https://github.com/farena-ai/noetrel/releases/tag/v6.12.2)** | Paste a chat ID before your question to reference a shared group conversation. A stale message cursor restarts at the newest page of the requested chat. |
| **[6.12.0](https://github.com/farena-ai/noetrel/releases/tag/v6.12.0)** | Ask one companion to draft and another to review in a group chat. Replies distinguish sampled frames, speech excerpts and scanned pages. |
| **[6.11.0](https://github.com/farena-ai/noetrel/releases/tag/v6.11.0)** | Pick up a recent plan in another verified direct chat. Companions vary repeated openings and give conversations room to breathe. |
| **[6.10.0](https://github.com/farena-ai/noetrel/releases/tag/v6.10.0)** | Find related tests as you edit and follow unfinished work after an interruption. Coding model rankings now consider recorded test results. |
| **[6.9.0](https://github.com/farena-ai/noetrel/releases/tag/v6.9.0)** | Copy a chat ID and preview an earlier conversation before referring to it. Check failed tests again and retrieve recent chats faster. |
| **[6.7.0](https://github.com/farena-ai/noetrel/releases/tag/v6.7.0)** | Create and edit images with an optional Basalt connection in personal chat or Image studio. Send a message on mobile with one tap while the keyboard is open. |
| **[6.6.0](https://github.com/farena-ai/noetrel/releases/tag/v6.6.0)** | Agents are prompted to check claims and explain corrections even under pressure to agree. Ask a compatible local video model about an MP4 or WebM clip in an owner chat. |
| **[6.5.1](https://github.com/farena-ai/noetrel/releases/tag/v6.5.1)** | Keep track of what an agent saw earlier when a different model replies. Give other speakers room to finish a conversation or lead a quiz. |
| **[6.5.0](https://github.com/farena-ai/noetrel/releases/tag/v6.5.0)** | Review who said what in Discord and exclude mistaken sources from personal recall. Choose how an agent follows a channel and when it joins the conversation. |
| **[6.4.1](https://github.com/farena-ai/noetrel/releases/tag/v6.4.1)** | Always Respond skips messages clearly addressed to someone else. Personal recall in Discord uses the sender’s account, even when two people share a display name. |
| **[6.4.0](https://github.com/farena-ai/noetrel/releases/tag/v6.4.0)** | Type across the full row and find the other tools in More. Search for a dial or setting and jump to its control. |
| **[6.3.0](https://github.com/farena-ai/noetrel/releases/tag/v6.3.0)** | Open Companion Studio to compare replies and lock personality dials. Search shared history and open the original message. |
| **[6.2.0](https://github.com/farena-ai/noetrel/releases/tag/v6.2.0)** | Choose a companion, move a personality dial and wait for the save confirmation. Reopen the same companion in Settings. The number and range match your last change. |
| **[6.1.0](https://github.com/farena-ai/noetrel/releases/tag/v6.1.0)** | Open **Coding workspace** in the sidebar or bookmark `/coding.html`. Inspect a failing line, prepare a rerun in the composer and preview a rollback in **History and recovery**. If the file changed again, recovery reports a conflict. |
| **[6.0.0](https://github.com/farena-ai/noetrel/releases/tag/v6.0.0)** | Browser profiles, a shared activity feed and action history. |
| **[5.6.0](https://github.com/farena-ai/noetrel/releases/tag/v5.6.0)** | Blueprints for repeatable projects and editable memory files. |
| **[4.8.0](https://github.com/farena-ai/noetrel/releases/tag/v4.8.0)** | **Live Canvas, Rewritten Right Panel, Spaces & Group Model Pickers:** Split-screen Interactive Live Canvas, Live Command Inspector right panel (Living Memory Graph + SVG Context Ring + Mission Pulse), 1-click Noetrel Spaces, Live Screen + Voice Co-Pilot, per-companion group chat model pickers (2×2 grid), safe project-aware chat archiving, opt-in auto-update (default off), and Today widgets + sidebar polish. |
| **[4.7.0](https://github.com/farena-ai/noetrel/releases/tag/v4.7.0)** | **Predictive Responses, Discord Personality Mode & Coding Accuracy:** Reliable browser + desktop predictive follow-ups, per-server/channel Discord Always Respond Personality Mode (images, PDFs, Word docs), `Ctrl+K` Command Palette, unified Coder Bar, auto-injected Symbol Repo Map, Verify-Before-Done workspace gate, Context Meter, mid-run compaction/failover & per-file Git staging + PR drafts. |
| **[4.6.0](https://github.com/farena-ai/noetrel/releases/tag/v4.6.0)** | **Mission Control, Project Terminal, NOETREL.md & Fast Updates:** Optional pre-update backup (`--no-backup`), default token budgets off unless set, Mission Control board (Pause/Steer), Project Terminal + Verify URL, colorized Git diff + per-file revert + worktrees, Checkpoint Resume banner, auto-injected `NOETREL.md` memory, routine templates, container sandboxes, voice-to-code & coding evals. |
| **[4.5.2](https://github.com/farena-ai/noetrel/releases/tag/v4.5.2)** | **Coder power tools & predictive responses:** `/diff`/`/test`/`/fix`/`/review`/`/commit` slash commands, `@file` workspace picker, clickable Git diff/commit drawer, 1-click "Fix this failure", desktop + mobile predictive follow-up chips, Model Scorecard UI, durable step checkpoints, atomic updates & PR #30. |
| **[4.5.1](https://github.com/farena-ai/noetrel/releases/tag/v4.5.1)** | **Authenticated document tabs, quota targets & APIs:** Short-lived view tickets fix "Sign in first" on Open in a new tab for PDFs/docs, weekly targets & standard rate-limit headers for quota meters, scorecard/checkpoints/workspace git endpoints, and Docker/Podman workspace docs. |
| **[4.5.0](https://github.com/farena-ai/noetrel/releases/tag/v4.5.0)** | **Workstation upgrade &amp; fleet ops:** Interactive Artifact Preview pane (HTML/SVG/code), 1-click top-bar theme toggle, Ticker Ask-Sara, durable turn checkpoints, model scorecard, workspace git awareness, quota soft targets, routine builder templates, and `noetrel fleet` CLI. |
| **[4.3.1](https://github.com/farena-ai/noetrel/releases/tag/v4.3.1)** | **Visual &amp; ticker polish:** Centered Today's What's next card, fixed ESPN sports on VPS servers with expanded sports/crypto/commodities/news tickers, replaced empty quota rings with live dots, fixed video avatar overlap, added ambient Today/Chat canvas, and added Noetrel + version to the Windows title bar. |
| **[4.3.0](https://github.com/farena-ai/noetrel/releases/tag/v4.3.0)** | **UI polish, open budgets &amp; uninterrupted long jobs:** Fixed clipped Day tools and Activity popovers, centered What's next, cleaned up quota pills, polished sidebar/Settings/Light &amp; Dark contrast, added contextual workspace shortcuts, made turn budgets wide open by default, and enabled mid-turn auto-compression. |
| **[4.2.1](https://github.com/farena-ai/noetrel/releases/tag/v4.2.1)** | **Faster, smaller pre-update backups:** Excludes rebuildable per-MCP caches (`.cache`, `.npm`, `node_modules`, `.venv`) from backups, runs fast `--no-workspaces` pre-update backups with gzip level 1, and prunes abandoned `.partial` files. |
| **[4.2.0](https://github.com/farena-ai/noetrel/releases/tag/v4.2.0)** | **Calmer navigation:** Collapsible Settings in Simple view, one-click Workspace Layout profiles, compact Day tools popover, phone Jump search, Studio/Work workspace switchers, and top-bar Activity &amp; approvals tray. |

<!-- sara:recent-releases:end -->

<details>
<summary><b>Earlier releases</b></summary>

| Version | Highlights |
|---|---|
| **3.80.0** · [Release notes](CHANGELOG.md) | Developer toolchains and project workspaces |
| **3.62.0** · [Release notes](CHANGELOG.md) | Noetrel branding |
| **3.50.0** · [Release notes](CHANGELOG.md) | Multiple companions on one server |

See [the full changelog](CHANGELOG.md) and [all published releases](https://github.com/farena-ai/noetrel/releases).

</details>

### What comes next

See the [public roadmap](docs/ROADMAP.md) for work in progress.

## For developers

Use the [coder guide](docs/FOR_CODERS.md) to connect a workspace or an existing editor.

### How the pieces fit together

The [architecture guide](docs/ARCHITECTURE.md) covers model routing, workspaces, tool permissions and storage.

### Published results

Review [benchmark methods and measurements](docs/RESULTS.md). The results apply to the versions, models and task sets listed there.

### Contributing

Read [the contribution guide](CONTRIBUTING.md) before submitting a patch.

## Comparing coding workflows

For a useful comparison, run the same task with the same model, time limit and permissions. Compare the final diff, passing checks, elapsed time and cost, including failed attempts. [Published results](docs/RESULTS.md) describe the conditions of earlier runs.

## Installation

**1. Docker (amd64 &amp; arm64)**

```sh
git clone https://github.com/farena-ai/noetrel && cd noetrel
sudo docker compose up -d                                # or add: --profile ollama
sudo docker compose logs sara | grep -A1 'owner token'   # grab your one-time setup code
```

**2. Linux Server (One-Command Installer)**

Supports Debian/Ubuntu, Fedora/RHEL/Alma/Rocky, Arch, and openSUSE — sets up systemd, private Node 24, backups, and `noetrel` CLI:

```sh
curl -fsSL https://raw.githubusercontent.com/farena-ai/noetrel/main/deploy/get-sara.sh | sudo bash
sudo noetrel status
```

**3. Windows, macOS, Phones &amp; NAS**

| Platform | How to install |
|---|---|
| **Windows** | Download the Windows installer from [Latest Release](https://github.com/farena-ai/noetrel/releases/latest) (runs locally or connects to your server) |
| **macOS** | `brew install --cask farena-ai/tap/sara` or `.dmg` from [Releases](https://github.com/farena-ai/noetrel/releases) (each macOS build is notarized separately) |
| **Android &amp; iOS** | [Google Play](https://play.google.com/store/apps/details?id=com.backstagecoding.sara) · iPhone Safari Add to Home Screen ([phone guide](docs/PHONE.md)) |
| **NAS &amp; Homelab** | `ghcr.io/farena-ai/noetrel` · TrueNAS, Proxmox, Unraid, CasaOS, Umbrel, HACS ([all install options](docs/INSTALL.md#other-ways-to-install)) |
| **From Source** | Requires Node 24+: `git clone https://github.com/farena-ai/noetrel && cd noetrel && npm ci && npm start` |

### Day-to-Day &amp; Fleet Commands

```sh
sudo noetrel status         # service health & last backup
sudo noetrel update         # fast backup, upgrade, auto-rollback on failure
sudo noetrel backup         # immediate backup
sudo noetrel restore FILE   # restore from backup
sudo noetrel access         # configure Tailscale, HTTPS domain, LAN, or local-only
sudo noetrel fleet status   # check all Noetrel instances on a host
sudo noetrel fleet update   # update all instances cleanly
```

<sub>The legacy `sara` CLI command, `farena-ai/sara` repo URL, and `ghcr.io/farena-ai/sara` image remain supported aliases.</sub>

---

## Documentation

| Topic | Guides |
|---|---|
| **Getting Started** | [Start here](docs/START_HERE.md) · [For coders](docs/FOR_CODERS.md) · [Install guide](docs/INSTALL.md) · [Feature tour](docs/FEATURES.md) · [How do I…?](docs/HOW_DO_I.md) · [FAQ](docs/FAQ.md) |
| **Models &amp; Hardware** | [Requirements](docs/REQUIREMENTS.md) · [Choosing a model](docs/CHOOSING_A_MODEL.md) · [What it costs](docs/COSTS.md) · [Private local mode](docs/PRIVATE_LOCAL.md) · [Results &amp; evals](docs/RESULTS.md) |
| **Clients &amp; Integrations** | [Desktop apps](docs/desktop.md) · [Your phone](docs/PHONE.md) · [CLI, VS Code &amp; MCP](docs/clients.md) · [Other apps &amp; API](docs/OTHER_APPS.md) · [SSH servers](docs/SSH.md) · [Home Assistant](docs/HOME_ASSISTANT.md) |
| **Extending &amp; Ops** | [Noetrel Store](docs/STORE.md) · [Extending Noetrel](docs/EXTENDING.md) · [Architecture](docs/ARCHITECTURE.md) · [Multiple servers](docs/SERVERS.md) · [Household](docs/HOUSEHOLD.md) · [Business](docs/BUSINESS.md) · [Operations](docs/OPERATIONS.md) |
| **Security &amp; Compliance** | [Security checklist](docs/SECURITY_CHECKLIST.md) · [Privacy](docs/PRIVACY.md) · [Compliance](docs/COMPLIANCE.md) · [Threat model](docs/THREAT_MODEL.md) · [Disclosures](docs/DISCLOSURES.md) · [Roadmap](docs/ROADMAP.md) |

---

## Trust and safety

- **Always-on safety layer:** Risky tool calls wait for your approval (in chat, side panel, or desktop notifications). A non-bypassable safety layer wraps every model call for AI disclosure, honesty when sincerely asked, crisis resources, and a hard block on sexual content involving minors ([compliance](docs/COMPLIANCE.md), [threat model](docs/THREAT_MODEL.md)).
- **Adult mode:** Off by default; requires an 18+ owner self-confirmation in the web UI ([details](docs/COMPLIANCE.md#adult-content)).
- **Zero credentials shipped:** Review every optional outgoing connection in [docs/PRIVACY.md](docs/PRIVACY.md). Report security issues privately via [SECURITY.md](SECURITY.md).

## License

- **License:** MIT — see [LICENSE](LICENSE) and [docs/CREDITS.md](docs/CREDITS.md).

---

<p align="center">
  <b>Ready to own your AI harness?</b><br><br>
  <a href="https://github.com/farena-ai/noetrel/releases/latest"><b>Download the latest release</b></a> ·
  <a href="docs/INSTALL.md"><b>Install Guide</b></a> ·
  <a href="https://github.com/farena-ai/noetrel"><b>★ Star on GitHub</b></a>
</p>
