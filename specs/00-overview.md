# 00 — Overview & System Architecture (v1.0)

## 1. Vision & Scope

**PersonalAssistant** is a full-featured macOS desktop application (`PersonalAssistant.app` packaged as an arm64 `.dmg`, launching automatically on boot by default) that unifies two workflows around a single repo-centric project registry (`routes.yaml`):

1. **Full Spokenly (`2.18.11`) Replacement with Real-Time Soniox STT:** Global dictation hotkey, floating transparent HUD pill with live waveform and streaming Soniox WebSocket interim/final transcription, multi-language hints, custom vocabulary boosting, customizable dictation modes and AI post-processing presets, per-app auto-mode switching, deterministic word replacements, Maccy-safe transient paste-at-cursor, searchable history, and word/time stats.
2. **Repo-Centric Automation Control Plane:**
   - **OpenWhispr Meeting Sync & Triage:** Read-only watcher on OpenWhispr's local SQLite DB detects recording stop, routes calls to matching `~/Projects/*` or `~/Privat/*` repos, writes gitignored raw transcripts, and dispatches Claude Opus (on subscription) to synthesize summaries, timelines, and audited updates to existing `.todos/` files. Unsorted calls trigger an interactive triage flow capable of scaffolding new folders under `~/Privat/` and updating `routes.yaml`.
   - **Downloads Triage:** Watches `~/Downloads`, extracts filename, macOS `kMDItemWhereFroms`, and bounded text/PDF/DOCX previews, suppresses unrelated noise, and raises a floating macOS action toast with clickable **Copy / Move / Open / Deny**.
   - **Voice Dispatch & Call-Safe Talk-Back:** Voice keyword dispatch (`Assistant Command` mode or dedicated hotkey) routes to T3 Code threads or an interactive Claude Code `computer-use` session, while a Claude `Stop` hook summarizes finished agent turns via TTS—automatically muting into a clickable `[Listen]` toast when a call or dictation is active.

---

## 2. Why This Beats Forking OpenClaw or Hermes Agent

General autonomous harnesses (OpenClaw, Hermes) focus on a single global personal workspace coupled with phone chat gateways (WhatsApp/Telegram/Slack) and complex multi-node daemons. PersonalAssistant takes a cleaner, repo-centric path:

1. **Memory lives in the target repo:** Summaries, timelines, and updated to-dos belong directly inside each project's `.meetings/` or `.local/` directory so coding agents in that repository read accurate project state immediately.
2. **Native macOS integration without bloat:** Uses a dedicated 4-layer stack (`Electron + React/Tailwind` + `Bun Backend/Middleware` + `Swift macos-helper` + existing `OpenWhispr`/`Claude`/`Codex`/`T3 Code`) rather than maintaining chat-bridge infrastructure.
3. **Self-updating procedural routing:** Every resolved triage item atomically updates `routes.yaml`, immediately teaching both meeting sync and `~/Downloads` triage about newly created `~/Privat/*` or git repositories.

---

## 3. Four-Layer Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. Frontend & Electron Shell (apps/desktop)                             │
│    • Main Dashboard & Settings (React 19 + Tailwind CSS v4, 8 views)    │
│    • Floating Dictation HUD Pill (AudioWorklet 16kHz PCM -> WS)         │
│    • Floating Action Toast (Copy/Move/Open/Deny, Triage, Listen, Alerts)│
│    • Tray Menu, Launch-at-Login (default ON), Keychain safeStorage      │
└──────────────────────────┬───────────────────────────┬──────────────────┘
                           │ Loopback HTTP/SSE/WS      │ Typed IPC
                           │ (127.0.0.1 + Bearer)      │
┌──────────────────────────▼───────────────────────────▼──────────────────┐
│ 2. Middleware Layer (packages/backend/src/middleware)                   │
│    • Bearer Auth & Strict Loopback CORS                                 │
│    • Zod Request Validation & Typed Error Envelope                      │
│    • ProviderFailoverChain + Circuit Breaker (Google -> Opus 5.5 -> Sol)│
│    • SSE Event Bus (/api/events) & Dictation WS Relay (/ws/dictation)   │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │
┌──────────────────────────────────▼──────────────────────────────────────┐
│ 3. Backend Services & SQLite (packages/backend & packages/cli)          │
│    • dictation/soniox.ts + modes.ts + session.ts                        │
│    • ingest/openwhispr/ (RO SQLite, Stop Detector, Router, Opus, Triage)│
│    • ingest/downloads/  (Settle, Extractors, Noise Gate, Resolver)      │
│    • voice/dispatch.ts  (Prefix Router, Computer-Use, Talk-Back TTS)    │
│    • state/db.ts        (bun:sqlite WAL, 11 tables, lease locks)        │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ CLI subprocess (JSON stdout)
┌──────────────────────────────────▼──────────────────────────────────────┐
│ 4. Native macOS Bridge (packages/native/macos-helper.swift)             │
│    • permissions (Accessibility, Microphone, Screen Recording, Automation)│
│    • active-app  (Frontmost NSRunningApplication bundleId + name)       │
│    • paste       (Maccy-safe org.nspasteboard.TransientType Cmd+V)      │
│    • open-settings (Deep-link System Settings privacy panes)            │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 4. Trust, Privacy & Subscription Boundaries

1. **Sanitized Repo vs Runtime Vault:** The Git repository stores code, specs, synthetic fixtures, and `*.example.yaml` templates only. Real `config.yaml` and `routes.yaml` live in `~/.config/personal-assistant/` (`0700`/`0600`), runtime DB/backups live in `~/.local/state/personal-assistant/`, and API keys (`soniox_api_key`, `elevenlabs_api_key`, `t3_webhook_secret`) live encrypted in `secrets.enc` via Electron `safeStorage` (macOS Keychain) and are synced to the backend over authenticated `127.0.0.1` POST—never stored in `config.yaml` or exposed to renderer state or `ps` arguments/env.
2. **Subscription & Failover Protection:**
   - Never scrapes consumer `claude.ai` OAuth tokens. Uses T3 Code webhooks or unmodified local CLIs (`gemini`, `claude`, `codex`).
   - When `auth_mode === "subscription"` on Claude CLI entries, `ANTHROPIC_API_KEY` is explicitly stripped from the child environment so Claude Code never silently falls back to pay-as-you-go API billing.
   - When Google (`gemini_cli`) exhausts quota or returns `429` / `RESOURCE_EXHAUSTED`, **`ProviderFailoverChain` opens Google's circuit breaker and immediately fails over to Anthropic `claude-opus-5-5` FIRST**, with Codex (`gpt-6.2-sol`) as secondary fallback.
3. **Path Confinement & Git Safety:** All repo writes, download copies/moves, and scaffold destinations must pass `resolveSafePath()` against `config.allowed_roots`. Raw transcripts require `git check-ignore -q` when inside a git repo unless `allow_tracked_raw: true`.
4. **Untrusted Content Framing & Reversibility:** Transcripts and download previews are fenced in `<untrusted_transcript>` / `<untrusted_file_preview>` blocks; headless synthesis runs restrict Claude Code tools to `--allowedTools Read,Edit,Write,Glob,Grep` (no `Bash`); existing `.todos/` and timeline files are snapshotted to `backups/<run_id>/` prior to edits.
5. **Non-Destructive Testing:** Tests and verification runs use `PA_TEST_MODE=1` with isolated temporary directories, bypassing launch-at-login registration and never mutating `~/.hammerspoon`, `~/.claude`, `~/Downloads`, or user repositories.
