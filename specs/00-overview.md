# 00 — Overview, Core Invariants & Verified Contracts (v1.0)

## 1. Vision & Scope

**PersonalAssistant** is a macOS desktop application (`PersonalAssistant.app` packaged as an arm64 `.dmg`, auto-starting at user login once installed) that replaces **Spokenly (`2.18.11`)** with native real-time **Soniox** streaming STT while unifying three repo-centric workflows around `routes.yaml`:

1. **Dictation (Spokenly Replacement):** Toggle dictation hotkey, floating HUD panel with live waveform and streaming Soniox interim/final text, custom vocabulary (`context.terms`), multi-language hints, modes with opt-in bounded AI cleanup, per-app auto-mode switching, deterministic word replacements, focus-checked Maccy-safe transient paste, and searchable history.
2. **OpenWhispr Meeting Sync & Triage:** Per-poll read-only reader on OpenWhispr's local SQLite DB detects finalized recordings, routes transcripts via a shared router, writes gitignored raw transcripts, and runs tool-free JSON-out Claude Opus synthesis applied strictly by Bun to produce summaries, timelines, and audited updates to existing `.todos/` files. Unsorted calls enter Inbox triage to attach or scaffold `~/Privat/*` or Git repositories.
3. **Downloads Triage:** Watches `~/Downloads`, extracts filename, macOS `kMDItemWhereFroms`, and native Apple `PDFKit`/`NSAttributedString` previews, suppresses unrelated noise, and surfaces a floating toast with clickable **Copy / Move / Deny**.
4. **Voice Dispatch & Call-Safe Talk-Back:** Voice commands route via keyword to T3 Code webhook threads (or interactive Terminal Claude) and interactive Claude Code `computer-use` (`computer`/`screen`), while a non-blocking Claude `Stop` hook TTS engine mutes automatically into a `[Listen]` toast whenever CoreAudio reports active microphone input.

---

## 2. Three-Process Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. Electron Shell + React 19 / Tailwind v4 (apps/desktop)               │
│    • Custom privileged `app://personalassistant/` origin                │
│    • 5 Views: Inbox | History | Dictation | Projects | Settings         │
│    • Floating HUD Panel (AudioContext 16kHz -> MessagePort -> Main)     │
│    • Floating Action Toast Panel (Copy/Move/Deny, Triage, Listen)       │
│    • Tray, Keychain safeStorage vault, Launch at Login, TCC queries     │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ Typed IPC (Main assertSender) + MessagePort
┌──────────────────────────────────▼──────────────────────────────────────┐
│ 2. Single-Writer Bun Backend (pa-backend) & Thin Client (pa CLI)        │
│    • Owns 0700 state dir, 0600 Unix Socket (`pa.sock`), and `state.db`  │
│    • Compiled single-source contracts (`packages/shared`)               │
│    • Soniox WS Proxy, OpenWhispr Poller, Downloads Watcher, Voice/TTS   │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ Subprocess (argv + stdin/stdout JSON)
┌──────────────────────────────────▼──────────────────────────────────────┐
│ 3. Native Swift Helper (packages/native/macos-helper.swift)             │
│    • `--version`, `active-app`, `paste`, `copy`, `mic-in-use`,          │
│      `extract-text`, `open-settings`                                    │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Core Invariants, Threat Model & v1.0 Scope Cuts

### Four System Invariants
1. **Resting-State-Only Database:** `state.db` (`packages/shared/src/sql.ts`) stores resting states only. In-flight claims (active synthesis, active download resolve, pending triage apply) and ephemeral TTL items (pending `computer-use` prompts, Stop-hook dedupe keys) live strictly in memory inside single-writer `pa-backend`, so crashes leave rows cleanly in `active` or `pending`.
2. **Main-Owned IPC Sender Policy:** Electron Main validates every IPC call against registered top-level frames and origin (`mainWindow`: all; `hudWindow`: dictation + audio `MessagePort`; `toastWindow`: inbox actions), enforcing `sandbox: true`, strict CSP, and denying `will-navigate` and `setWindowOpenHandler`.
3. **Input-Trust Provider Eligibility (`providers.roles`):**
   - `roles.default = ["google", "anthropic", "codex"]`: runs Google (`agy`) first for trusted user-spoken dictation cleanup; on quota/error cooldown, fails over immediately to **Anthropic `claude-opus-5-5` first**, then Codex.
   - `roles.untrusted_content = ["anthropic"]`: handles untrusted meeting transcripts, download previews, and Stop-hook distillation using **only** tool-free adapters (`claude --tools ""`), verified at config load. When cooling down, deferred work waits until `cooldown_until` without incrementing `attempts`.
4. **Strict Ownership Split:** `pa-backend` is the sole writer to `state.db`, `config.yaml`, `routes.yaml`, and `pa.sock`; `pa` CLI talks exclusively over `pa.sock`; Electron Main owns Keychain `safeStorage`, macOS TCC permission queries, Dock visibility, and Login Items.

### Threat Model & Scope Cuts
- **In Scope:** Untrusted websites or renderer navigation reaching backend IPC; untrusted transcripts, downloaded files, and voice prompts attempting prompt injection, path/symlink escape, archive expansion DoS, or Git hook/source tampering; secret or API-billing leaks via config, logs, or subprocess environments.
- **Out of Scope:** Hostile same-UID local host processes already executing as the logged-in macOS user (mitigated cleanly by `0700`/`0600` directories/sockets and standard desktop boundaries).
- **Explicit v1.0 Cuts:** Toggle-only dictation (hold-to-talk deferred); single `Terminal.app` launcher for Computer Use; no `personalassistant://` URL scheme; no Hammerspoon `notify-queue/`; no `ollama`, `apple_speech`, `local_cmd` TTS, Soniox TTS, remote model discovery, or analytics dashboard.

---

## 4. Verified External Contracts (`2026-11-27`)

| Boundary | Verified Fact & Exact Probe | Unverified / Guard |
| --- | --- | --- |
| **Soniox Real-Time WS** | Docs verified: `wss://stt-rt[.region].soniox.com/transcribe-websocket`; header `Authorization: Bearer <key>`; `stt-rt-v6`; `pcm_s16le` 16kHz mono; end stream via **empty text frame `""`**; `<end>`/`<fin>` control tokens; concat `.text` with `""`. | Live E2E tested via opt-in `pa doctor --live` (2s WAV). Empty binary frames forbidden. |
| **Antigravity CLI (`agy` `1.5.15`)** | Probed `agy --help` & `agy models`: `-p --model gemini-4-hydrogen-medium --output-format json --json-schema <file> --mode plan --sandbox --disable-slash-commands --print-timeout <sec>s`. | `agy` retains read tools and plain stdin behavior with `-p` is unverified until `pa doctor --live`; blocked from `untrusted_content`. |
| **Claude CLI (`claude` `2.1.332`)** | Probed `claude --help`: `-p --model claude-opus-5-5 --tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}' --output-format json --json-schema <json> --disable-slash-commands --no-session-persistence` via stdin. | Never pass `--bare` (skips Keychain subscription OAuth). Stop-hook `last_assistant_message` documented in v2.1.47+, verified at runtime with `pa doctor --live`. |
| **Codex CLI (`codex` `0.172.0`)** | Probed `codex exec --help`: `exec -m gpt-6.2-sol -s read-only --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --output-schema <file> -o <outFile> -` via stdin. | Retains read-only sandbox shell commands; blocked from `untrusted_content`. |
| **Bun `1.3.14`** | Probed directly: `Bun.serve({ unix })` handles HTTP, SSE, and Node `http.request({ socketPath })` chunked streaming; `bun build --compile --target=bun-darwin-arm64` runs after individual `codesign --force --sign -`. | Never use `--deep` codesign. |
| **OpenWhispr `1.11.0`** | Probed live DB schema: WAL `transcriptions.db`; `folders` unique per `(space_id, account_id, name)`; `notes` has no active-recording column; `sidecar-pids/` unused. | Live stop timing confirmed manually during QA checklist. |
| **T3 Code Webhook** | Probed MCP tool schema: `schedule_task` (`type: "webhook"`) issues token-bearing URL, checks `X-PA-Signature`, uses `dedupe.replayKey` + `maxDeliveryAgeMinutes`, returns queued only. | Optional Voice Dispatch only; omitted from synthesis/triage. |
| **CoreAudio / PDFKit / `NSAttributedString`** | Probed macOS 26.5 SDK headers (`AudioHardware.h`): `DeviceIsRunningSomewhere` is device-wide and must pair with `kAudioObjectPropertyScopeInput` streams. | Confirmed in Swift `macos-helper` smoke tests. |

---

## 5. Cloud Consent & Diagnostic Hygiene

`openwhispr.enabled` and `downloads.enabled` default to `false` until consented during 3-step first-run onboarding (explicitly disclosing off-device text sent per feature). `GET /api/logs/export` strips all transcripts, previews, prompts, responses, webhook URLs, and secrets.
