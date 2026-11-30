# 00 — Overview, Core Invariants & Verified Contracts (v1.0)

## 1. Vision & Scope

**PersonalAssistant** is a macOS desktop application (`PersonalAssistant.app` packaged as an arm64 `.dmg`, auto-starting at user login once installed) that replaces **Spokenly (`2.18.11`)** with native real-time **Soniox** streaming STT while unifying three repo-centric workflows around `routes.yaml`:

1. **Dictation (Spokenly Replacement):** Toggle dictation hotkey, floating HUD panel with live waveform and streaming Soniox interim/final text, custom vocabulary (`context.terms`), multi-language hints, modes with opt-in bounded AI cleanup, per-app auto-mode switching, deterministic word replacements, focus-checked Maccy-safe transient paste, and searchable history.
2. **OpenWhispr Meeting Sync & Triage:** Per-poll read-only reader on the local SQLite DB of **OpenWhispr PA** ([07](./07-openwhispr-fork.md), a fork adding Soniox, a no-speech meeting stop, and push-to-talk commands; it also replaces item 1's dictation in v1) detects finalized recordings per configured folder, routes transcripts via a shared router, writes gitignored raw transcripts, and runs tool-free JSON-out Claude Opus synthesis applied strictly by Bun to produce summaries, timelines, Markdown audit tables, and ownership-safe updates to `.todos/`. Unsorted or tracked calls enter Inbox triage to attach or scaffold `~/Privat/*` or Git repositories.
3. **Downloads Triage:** Watches `~/Downloads` per directory, extracts filename, macOS `kMDItemWhereFroms`, plain-text slices, and native Apple `PDFKit` previews, suppresses unrelated noise, and surfaces a floating toast with clickable **Copy / Move / Deny**.
4. **Voice Dispatch & Call-Safe Talk-Back:** Voice commands route via prefix to T3 Code webhook threads (or interactive Terminal Claude) and interactive Claude Code `computer-use` (`computer:` / `screen,`), while a non-blocking Claude `Stop` hook TTS engine mutes automatic playback into a `[Listen]` toast whenever non-PA CoreAudio input is active.

---

## 2. Three-Process Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. Electron Shell + React 19 / Tailwind v4 (apps/desktop)               │
│    • Custom privileged `app://personalassistant/` origin                │
│    • 5 Views: Inbox | History | Dictation | Projects | Settings         │
│    • Floating HUD Panel (Warm AudioContext -> per-session mic -> Port)  │
│    • Floating Action Toast Panel (Copy/Move/Deny, Triage, Listen)       │
│    • Tray, Keychain safeStorage vault, Launch at Login, TCC queries     │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ Typed IPC (Main assertSender) + MessagePort
┌──────────────────────────────────▼──────────────────────────────────────┐
│ 2. Single-Writer Bun Backend (pa-backend) & Thin Client (pa CLI)        │
│    • Owns 0700 state dir, `flock` `backend.lock`, and 0600 `pa.sock`    │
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
1. **Resting-State-Only Database & Single `flock` Lock:** `state.db` (`packages/shared/src/sql.ts`) stores resting states only; `pa-backend` acquires a kernel-released non-blocking `flock` lock on `stateDir/backend.lock` (`@pa/shared/lock`) before touching `pa.sock` or opening `state.db`. In-flight claims and ephemeral TTL items (pending voice launch payloads, Stop-hook dedupe keys) live strictly in memory inside single-writer `pa-backend`, so crashes re-run idempotently.
2. **Main-Owned IPC Sender Policy:** Electron Main validates every IPC call against registered top-level frames and exact origin (`mainWindow`: all; `hudWindow`: dictation + audio `MessagePort`; `toastWindow`: inbox actions), enforcing `sandbox: true`, Markdown HTML-escaping + strict CSP, and denying unexpected navigation and popups.
3. **Input-Trust Provider Eligibility (Derived by Construction):**
   - `providers.chain = ["google", "anthropic", "codex"]`: runs Google (`agy`) first for trusted user dictation cleanup (one attempt per call within `cleanup_deadline_ms`); on error cooldown, fails over across calls to **Anthropic `claude-opus-5-5` first**, then Codex.
   - Untrusted content (meeting routing/synthesis, download classification, speech distillation) derives strictly via `getUntrustedProviders(config)` from `TOOL_FREE_PROVIDERS` (`["anthropic"]`, `claude --tools ""`) — not user-configurable — and defers until `cooldown_until` without incrementing `attempts`.
4. **Strict Ownership Split:** `pa-backend` is the sole writer to `state.db`, `config.yaml`, `routes.yaml`, and `pa.sock`; `pa` CLI talks exclusively over `pa.sock`; Electron Main owns Keychain `safeStorage`, macOS TCC permission queries, Dock visibility, and Login Items.

### Threat Model & Scope Cuts
- **In Scope:** Untrusted websites or renderer navigation reaching backend IPC; untrusted transcripts, downloaded files, and voice prompts attempting prompt injection, path/symlink escape, Markdown/HTML injection, or Git tracking/hook tampering; secret or API-billing leaks via config, logs, or subprocess environments.
- **Out of Scope:** Hostile same-UID local host processes already executing as the logged-in macOS user (`0700`/`0600` directories/sockets provide standard boundary), and parser RCE inside third-party OS frameworks such as Apple `PDFKit` invoked inside the short-lived bounded `macos-helper extract-text` subprocess (`25 MB` input cap, `3s` `SIGKILL`).
- **Explicit v1.0 Cuts:** `.docx`/`.rtf` content previews (classified via filename + `WhereFroms` only; plain text + `.pdf` via `PDFKit` only); toggle-only dictation (hold-to-talk deferred); single `Terminal.app` launcher for Computer Use; no Dismiss endpoint for `failedMeetings`; no `personalassistant://` URL scheme; no Hammerspoon `notify-queue/`; no `ollama`, `apple_speech`, `local_cmd` TTS, Soniox TTS, remote model discovery, or analytics dashboard.

---

## 4. Verified External Contracts (`2026-11-27`)

| Boundary | Verified Fact & Exact Probe | Unverified / Guard |
| --- | --- | --- |
| **Soniox Real-Time WS** | Docs verified: `wss://stt-rt[.region].soniox.com/transcribe-websocket`; header `Authorization: Bearer <key>`; `stt-rt-v6`; `pcm_s16le` 16kHz mono; end stream via **empty text frame `""`**; `<end>`/`<fin>` control tokens; concat `.text` with `""`. | Live E2E tested via opt-in `POST /api/doctor/live`. Empty binary frames forbidden. |
| **Antigravity CLI (`agy` `1.5.15`)** | Probed `agy --help` & `agy models`: `-p --model gemini-4-hydrogen-medium --output-format json --json-schema <file> --mode plan --sandbox --disable-slash-commands --print-timeout <sec>s`. | Retains read tools; excluded from `TOOL_FREE_PROVIDERS`. |
| **Claude CLI (`claude` `2.1.332`)** | Probed `claude --help`: `-p --model claude-opus-5-5 --tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}' --output-format json --json-schema <json> --disable-slash-commands --no-session-persistence` via stdin. | Never pass `--bare` (skips Keychain OAuth). Stop hook verified via `POST /api/doctor/live`. |
| **Codex CLI (`codex` `0.172.0`)** | Probed `codex exec --help`: `exec -m gpt-6.2-sol -s read-only --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --output-schema <file> -o <outFile> -` via stdin. | Retains read-only sandbox shell commands; excluded from `TOOL_FREE_PROVIDERS`. |
| **Bun `1.3.14` & macOS `flock`/APFS** | Probed via `lock.test.ts` (`bun:ffi` `libSystem.B.dylib` `flock(fd, 6)`): refuses second Bun process while held, releases on `SIGKILL`, and is NOT inherited by `Bun.spawn(["sleep","30"])` (`O_CLOEXEC`); `fs.realpathSync.native` returns exact APFS casing (`CamelDir`); `Bun.serve({ unix })` handles HTTP/SSE/chunked streams; `bun build --compile` works after per-binary `codesign`. | Never FFI variadic syscalls on arm64 (`fs.openSync` opens fd). Never use `--deep` codesign. |
| **OpenWhispr `1.11.0`** | Probed live DB & app bundle: `CFBundleIdentifier = com.gizmolabs.openwhispr`; WAL `transcriptions.db`; `folders` unique per `(space_id, account_id, name)`; `notes` has no recording column; `sidecar-pids/` unused. | Live stop timing confirmed manually during QA checklist. |
| **T3 Code Webhook** | Probed MCP tool schema: `schedule_task` (`type: "webhook"`) issues URL, checks `X-PA-Signature`, uses `dedupe.replayKey` + `maxDeliveryAgeMinutes`, returns queued only. | Optional Voice Dispatch only; omitted from synthesis/triage. |
| **CoreAudio / `PDFKit`** | Probed macOS 26.5 SDK (`AudioHardware.h:1982`): `kAudioProcessPropertyIsRunningInput = 'piri'` reports active per-process input via `kAudioHardwarePropertyProcessObjectList`; `PDFDocument` extracts `.pdf` text. | Confirmed in compiled `macos-helper` smoke tests. |

---

## 5. Cloud Consent & Diagnostic Hygiene

First-run onboarding explicitly discloses off-device text sent for **Dictation cleanup** (active cloud cleanup modes can be switched to `verbatim` anytime), **OpenWhispr ingest**, **Downloads triage**, and **Talk-Back** distillation / ElevenLabs TTS; `openwhispr.enabled` defaults to `true` (meeting sorting is the core feature) and `downloads.enabled` to `false` until consented. `GET /api/logs/export` strips all transcripts, previews, prompts, responses, webhook URLs, and secrets.
