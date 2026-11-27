# 00 — Overview, Threat Model & Verified Contracts (v1.0)

## 1. Vision & Scope

**PersonalAssistant** is a macOS desktop application (`PersonalAssistant.app` packaged as an arm64 `.dmg`, auto-starting at user login once installed) that replaces **Spokenly (`2.18.11`)** with native real-time **Soniox** streaming STT while unifying three repo-centric workflows around a single project registry (`routes.yaml`):

1. **Dictation (Spokenly Replacement):** Toggle dictation hotkey, floating HUD panel with live waveform and streaming Soniox interim/final text, custom vocabulary (`context.terms`), multi-language hints, modes with opt-in bounded AI cleanup, per-app auto-mode switching, deterministic word replacements, focus-checked Maccy-safe transient paste, and searchable history.
2. **OpenWhispr Meeting Sync & Triage:** Per-poll read-only reader on OpenWhispr's local SQLite DB detects finalized recordings, routes transcripts via a shared router, saves gitignored raw transcripts, and runs no-tool JSON-out Claude Opus synthesis applied strictly by Bun to produce summaries, timelines, and audited updates to existing `.todos/` files. Unsorted calls enter Inbox triage to attach or scaffold new `~/Privat/*` or Git repositories.
3. **Downloads Triage:** Watches `~/Downloads`, extracts filename, macOS `kMDItemWhereFroms`, and native Apple `PDFKit`/`NSAttributedString` previews, suppresses unrelated noise, and surfaces a floating toast with clickable **Copy / Move / Deny**.
4. **Voice Dispatch & Call-Safe Talk-Back:** Voice commands route via keyword to T3 Code webhook threads (or interactive Terminal Claude) and interactive Claude Code `computer-use` (`computer`/`screen`), while a non-blocking Claude `Stop` hook TTS engine mutes automatically into a `[Listen]` toast whenever CoreAudio reports an active call or mic session.

---

## 2. Three-Process Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. Electron Shell + React 19 / Tailwind v4 (apps/desktop)               │
│    • Custom privileged `app://personalassistant/` origin                │
│    • 5 Views: Inbox | History | Dictation | Projects | Settings         │
│    • Floating HUD Panel (AudioContext 16kHz -> MessagePort -> Main)     │
│    • Floating Action Toast Panel (Copy/Move/Deny, Triage, Listen)       │
│    • Menu Bar Tray, Keychain safeStorage vault, Launch at Login         │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ Typed IPC + MessagePort
┌──────────────────────────────────▼──────────────────────────────────────┐
│ 2. Single-Writer Bun Backend (pa-backend) & Thin Client (pa CLI)        │
│    • Listens strictly on 0700 Unix Domain Socket (`pa.sock`)            │
│    • Unified ProviderFailoverChain (JSON-out CLI adapters + cooldowns)  │
│    • Soniox WS Proxy, OpenWhispr Poller, Downloads Watcher, Voice/TTS   │
│    • Single-writer bun:sqlite WAL state DB (`state.db`)                 │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ Subprocess (argv + stdin/stdout JSON)
┌──────────────────────────────────▼──────────────────────────────────────┐
│ 3. Native Swift Helper (packages/native/macos-helper.swift)             │
│    • `active-app`   (frontmost NSRunningApplication pid + bundleId)     │
│    • `paste`        (IsSecureEventInputEnabled + Maccy transient Cmd+V) │
│    • `copy`         (explicit clipboard write)                          │
│    • `mic-in-use`   (CoreAudio kAudioDevicePropertyDeviceIsRunning...)  │
│    • `extract-text` (Apple PDFKit / NSAttributedString bounded reader)  │
│    • `open-settings` (macOS System Settings privacy deep links)         │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## 3. Threat Model & Explicit v1.0 Scope Cuts

### Threat Model
- **In Scope:**
  - Untrusted websites or Electron navigation attempting to reach local services or IPC bridges (mitigated by `0700` Unix socket `pa.sock` owned by Electron Main, strict `app://` custom origin, `contextIsolation: true`, no preload wildcard access).
  - Untrusted meeting transcripts, download filenames/previews, and spoken prompts attempting prompt injection, path traversal, symlink escape, zip-bombs, or Git hook/source modification (mitigated by no-tool JSON-out LLM calls in empty temp `cwd`, `<untrusted_*>` delimiters, component-wise `resolveSafePath`, `git check-ignore` + `ls-files` verification, native PDFKit/NSAttributedString extraction, and `kv_state` ID launch for `computer-use`).
  - Secret or API billing leakage via config files, diagnostic exports, logs, or child process environments (mitigated by Keychain `safeStorage`, `buildProviderEnv()`, stripping secrets from diagnostic bundles).
- **Out of Scope:**
  - Hostile same-UID processes already executing locally as the logged-in macOS user (standard macOS desktop trust boundary; socket/state dirs use `0700` and `0600` permissions).

### Explicit v1.0 Scope Cuts (Deferred Post-v1)
- Toggle-only dictation (hold-to-talk key-up event tap deferred).
- Single interactive `Terminal.app` launcher for Computer Use (no Ghostty/tmux adapters).
- No `personalassistant://` custom URL scheme (avoids browser attack surface).
- No Hammerspoon `notify-queue/` bridge (Electron Floating Action Toast handles actions natively).
- No `ollama`, `apple_speech` STT fallback, `local_cmd` TTS, Soniox TTS, remote model discovery, or dictation analytics dashboard.

---

## 4. Verified External Contracts (`2026-11-27`)

Every external dependency contract below was directly verified against documentation or installed binaries:

| Boundary | Verified Contract | Residual Risk / Guard |
| --- | --- | --- |
| **Soniox Real-Time WS** | `wss://stt-rt[.region].soniox.com/transcribe-websocket` (`us` omits region); auth via upgrade header `Authorization: Bearer <key>`; model `stt-rt-v6`; `audio_format: "pcm_s16le"`, `sample_rate: 16000`, `num_channels: 1`; end stream with **empty text frame `""`**; filter `<end>` & `<fin>` control tokens; concat token `.text` with `""`. | Soniox also offers TTS (deferred post-v1). `ws.send(new Uint8Array(0))` does NOT end stream — strictly forbidden. |
| **Antigravity CLI (`agy` `1.5.15`)** | `-p --model gemini-4-hydrogen-medium --output-format json --json-schema <file> --mode plan --sandbox --disable-slash-commands --print-timeout <sec>` via stdin. (`gemini` CLI retired/absent; `gemini-2.5-pro` not in `agy models`.) | `agy` has no flag to disable read-only tools. Mitigated by `--sandbox --mode plan`, empty temp `cwd`, and keeping private transcripts off Google via `roles.private_content`. |
| **Claude CLI (`claude` `2.1.332`)** | `-p --model claude-opus-5-5 --tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}' --output-format json --json-schema <json> --disable-slash-commands --no-session-persistence` via stdin. | **NEVER** pass `--bare` (skips Keychain subscription OAuth). Strip API/cloud vars via `buildProviderEnv()`. |
| **Codex CLI (`codex`)** | `exec -m gpt-6.2-sol -s read-only --ephemeral --skip-git-repo-check --output-schema <file> -o <outFile> -` via stdin. | Empty temp `cwd`; strip `OPENAI_API_KEY` for subscription mode. |
| **Bun `1.3.14`** | `Bun.serve({ unix })` handles HTTP, SSE, and Node `http.request({ socketPath })` chunked streaming; `bun build --compile --target=bun-darwin-arm64` runs after individual `codesign --force --sign -`. | Never use deprecated `codesign --deep` on compiled Bun Mach-O binaries. |
| **OpenWhispr `1.11.0`** | SQLite WAL `transcriptions.db`; `folders` unique per `(space_id, account_id, name)`; `notes` lacks recording-state column. | `sidecar-pids/` hosts persistent services and is NOT used; poll opens RO, snapshots WAL if needed, and closes immediately. |
| **T3 Code Webhook** | T3 `schedule_task` (`type: "webhook"`) generates token-bearing URL (stored in Keychain vault), validates single HMAC header `X-PA-Signature: sha256=<hex>`, uses `dedupe.replayKey` + `maxDeliveryAgeMinutes`. | Webhook delivery queues a run only (no completion status). Only used for optional Voice Dispatch. |

---

## 5. Cloud Consent, Privacy & Failover Rules

1. **Opt-In Ingestion & First-Run Disclosure:** `openwhispr.enabled` and `downloads.enabled` default to `false` until enabled during 3-step onboarding (Permissions -> Soniox Key -> Test Dictation & Opt-Ins), where off-device data sent per workflow is disclosed clearly.
2. **Subscription Failover Policy (Defined Once):**
   - `roles.default = ["google", "anthropic", "codex"]`: runs Google (`agy`) first for dictation cleanup and download classification; on quota/429 exhaustion, fails over immediately to **Anthropic `claude-opus-5-5` FIRST**, then Codex.
   - `roles.private_content = ["anthropic", "codex"]`: keeps meeting routing, meeting synthesis, and speech distillation off unverified-retention providers by default (prioritizing **Anthropic `claude-opus-5-5`**).
3. **Diagnostic Safety:** Exported diagnostic bundles redact all transcripts, file previews, provider prompts/responses, webhook URLs, and API secrets.
