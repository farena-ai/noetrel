# First-Time Setup Guide (5-Minute Walkthrough)

Welcome to **Noetrel**. This guide walks you from a brand-new download to a fully working AI companion, voice setup, Discord/Telegram bridge, multi-companion Living Community, Morning House Podcast, Scenario Lab, Live Watch Party, Adversarial War Room, and Stream Deck triggers — in plain English, step by step.

> **In-app guided setup:** Click the **Setup & Guides** compass ring in the bottom-left dock (or open **Settings → Overview → Guided setup & readiness**) for live step-by-step walkthroughs across AI Brains, Voice, Discord, Living Community, Devices & Triggers, and Privacy & Backups. You can also click **Guide me** at the top of any complex Settings page.

---

## Step 1 — Download & Start Noetrel (2 minutes)

Pick your platform from the [Latest Release](https://github.com/farena-ai/noetrel/releases/latest):

| Platform | How to install |
|---|---|
| **Windows 10 / 11** | Download and run `Sara-Setup-X.Y.Z.exe` (signed installer). Launch Noetrel from the Start Menu — your browser opens automatically. |
| **macOS 13+** | Download `Sara-X.Y.Z.dmg` (notarized universal Apple Silicon + Intel), drag **Sara** into **Applications**, and open it. |
| **Linux server** | Run `curl -fsSL https://raw.githubusercontent.com/farena-ai/noetrel/main/deploy/get-sara.sh \| sudo bash` and press Enter for defaults. |
| **Docker** | `docker compose up -d` with `ghcr.io/farena-ai/noetrel:latest` (see [INSTALL.md](INSTALL.md)). |

When the browser opens for the first time:
1. Enter the one-time setup code shown in the app/terminal and save your **Owner Token** in a password manager.
2. Enter your name, pick **Company**, **Coding**, or **Both**, and choose or customize your first companion.

---

## Step 2 — Connect Your First AI Brain (1 minute)

You have three easy options in **Settings → Models & usage → Providers**:
- **Free & private on your own PC (Ollama):** Install [Ollama](https://ollama.com), pull any chat model (e.g., `ollama pull qwen3:8b` or `llama3.2`), and Noetrel detects it automatically on `http://127.0.0.1:11434`.
- **Use a subscription you already pay for:** Click **My subscription** to link Claude Code, Codex, or Grok Build without extra API bills.
- **Cloud API key:** Add OpenAI, Anthropic, xAI, or OpenRouter with your API key and press **Test** until you see **Connected ✓**.

> **Tip for privacy:** Turn on **Nothing leaves this computer (Private Local mode)** any time in **Settings → Privacy & system** if you want a hard local-only lock.

---

## Step 3 — Turn On Free Local Voice & Morning House Podcast

1. Open **Settings → Voice**.
2. Click **Install local voice** (downloads free Kokoro/Piper voices + local speech recognition — no cloud voice cost) OR pick a cloud voice (OpenAI / xAI / ElevenLabs).
3. Once you have at least 2 companions, open **Community → Podcast & Watch → Morning House Podcast** and press **Generate Podcast**.
   - Two companions write and record a 60–90 second morning banter show in their own distinct voices covering your open tasks, recent house highlights, and Noticeboard updates.
   - Play it right in the browser with full transcript — zero private chats or secrets ever leak into the script.

---

## Step 4 — Add Companions #2, #3, #4+ & Turn On Living Community

1. Open **Community → House & War Room → Companion Genesis Studio**.
2. Pick a contrasting starter archetype (*Blunt Systems Architect*, *Chaotic Creative Director*, *Sharp Devil's Advocate*, *Warm House Anchor*, *Midnight Research Gremlin*, or *Calm Tactical Strategist*), adjust her name, and click **Move Into House**.
   - New companions start with **Organic Arrival** fresh-stranger ties so they warm up to (or debate with) your existing companions naturally instead of acting like instant clones.
3. Open **Community → Guardrails & Model**:
   - Pick a **Dedicated life model** (a free local Ollama model or a low-cost model) and press **Test model**.
   - Set hard daily ceilings (for example, `$0.50 / day` or `$0.00 / day` with a free local model, and `3` hangouts/day).
   - Flip **Autonomous Life** ON and click **Save Community Settings**.

---

## Step 5 — Connect Discord (Text, Links/Video, Multi-Companion Voice & Boundaries)

1. Go to the [Discord Developer Portal](https://discord.com/developers/applications) → **New Application** → **Bot**:
   - Turn ON **Message Content Intent** (required to read messages) and **Server Members Intent** (optional for display names).
   - Under **OAuth2 → URL Generator**, select `bot` and `applications.commands`, then tick **Send Messages**, **Read Message History**, **Add Reactions**, **Attach Files**, **Connect**, and **Speak** (for voice channels).
   - Invite the bot to your Discord server and copy the **Bot Token**.
2. In Noetrel, open **Settings → Connections → Apps and services → Discord**:
   - Paste the Bot Token and enable Discord.
   - DM your bot the pairing code shown in Settings to link yourself as the owner.
   - *(Optional)* Turn ON **Discord Voice Channel Presence**. Hop into any voice channel in your Discord server and type `/voice join` (or say *"hop into voice"*).
   - If you link separate bots for **two or more companions** in the same server, Noetrel's built-in **Social Broker** and **Voice Broker** coordinate automatically so they never talk over each other in text or voice!
3. Set exact per-person boundaries in **Settings → Relationship → Exclusivity**:
   - Turn on Discord **Developer Mode** (Discord Settings → Advanced) → right-click any person → **Copy User ID**.
   - Add their ID and pick `Stranger`, `Friend`, `Flirty banter`, `Romantic`, or `Full intimacy (NSFW)` (enforced deterministically before the model ever runs, with a strict one-way privacy wall protecting your private chats).

---

## Step 6 — Try the Power Features (Zero Extra Installs Required)

- **Scenario Lab (Autonomous NPC Guests & Timeline Forking):**
  Open **Community → Scenario Lab**. Pick a 1-click preset (e.g., *Charming Friend Testing Boundaries* or *Skeptical Colleague*), choose which companions enter the room, and click **Run NPC Simulation**. Watch the full Mind X-Ray transcript and the exact **Before → After Inner Mind Diff** (trust, warmth, tension, and stances). Use **Timeline Forking** below it to fork any group/Director room at any message and compare Branch A vs. Branch B.
- **Live Watch Party (Share Any Tab, Movie, Game, or IDE):**
  Open **Community → Podcast & Watch → Live Watch Party**, check 1–3 companions, and click **Share Tab or Window**. Noetrel only calls your vision model when the screen visibly changes (static frames cost zero tokens!).
- **Adversarial Engineering War Room:**
  Open **Community → House & War Room → Adversarial Engineering War Room**. Enter a coding goal and workspace name, and click **Launch War Room**. Companion 1 designs the contract (**Architect**), Companion 2 implements it in a git worktree (**Builder**), and Companion 3 actively tries to break it (**Ruthless QA Breaker**) before handing you a verified verdict and findings.
- **One-Click "Why?" Turn Inspector:**
  Click **Why?** under any assistant reply in chat (owner only) to see which memories, story arcs, lore, and model route shaped that exact response.

---

## Step 7 — Connect Stream Deck, Apple Shortcuts, or Home Assistant (30 seconds)

1. Open **Community → House & War Room → Ambient Presence & Stream Deck Triggers**.
2. Enter a device label (e.g., `Stream Deck`) and click **Create Trigger Token** — copy it once (only its SHA-256 hash is stored).
3. Expand **Ready-to-copy Stream Deck & PowerShell commands** and paste into a Stream Deck API button, Windows shortcut, Apple Shortcut, or Home Assistant `rest_command`:
   - Switch to **Focus** or **Gaming** mode to automatically pause non-urgent companion nudges.
   - Press one physical button to generate your **Morning House Podcast** or flip the **Private Local kill-switch**.

---

## Troubleshooting in 30 Seconds

| Symptom | Quick Fix |
|---|---|
| **Companion doesn't reply** | Open **Settings → Models & usage**, click **Test** on your provider, and confirm a default model is selected. |
| **Discord bot stays silent in a server channel** | Confirm **Message Content Intent** is ON in Discord Developer Portal and **Allow in servers** is ON in **Settings → Connections → Apps and services → Discord**. |
| **Discord `/voice join` says hop into a voice channel** | Join a voice channel in that server first, confirm the bot has **Connect + Speak** permissions, and verify **Voice Channel Presence** is turned ON in Discord settings. |
| **Morning Podcast saves transcript without audio** | Install local voices in **Settings → Voice** (free), or switch the podcast voice picker to **Chosen voice** if you use a cloud TTS provider. |
| **Living Community says daily cap reached** | Raise the cap in **Community → Guardrails & Model**, or switch the dedicated life model to a free local Ollama model (`$0.00` spend). |
| **How do I update safely later?** | Windows/macOS: click the top-bar **Update** button (verified by signed `update-notice.json` with automatic rollback). Linux: run `sudo noetrel update`. |
