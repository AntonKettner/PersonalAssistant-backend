# 05 — Voice Dispatch, Computer-Use & Call-Safe Talk-Back

## 1. Voice Dispatcher (`packages/backend/src/voice/dispatch.ts`)

Triggered via Dictation `Assistant Command` mode (`output: "voice_dispatch"`), dedicated voice hotkey (`voice.hotkey`, default `CommandOrControl+Shift+A` — avoiding macOS `Cmd+Opt+Space` Finder shortcut), Dashboard Voice input, or `pa voice dispatch --text "..."`.

### Deterministic Prefix Router (English & German, Case-Insensitive)

Strip optional `"hey"` / `"ok"`, then evaluate in order:

1. **Computer-Use Prefix (`computer`, `screen`, `desktop`, `bildschirm` + `,`/`:`/whitespace):**
   - Verifies `claude` CLI is installed and checks TCC guidance (Accessibility/Screen Recording belong to `Terminal.app` when Terminal hosts interactive Claude).
   - Stores `{ prompt, cwd: roots.privat, created_at }` in `kv_state` under `pending_computer_use:<uuid>` (`5m` TTL).
   - Emits HUD alert (`"Opening Terminal for Claude Computer-Use..."`), then launches `Terminal.app` running fixed command `pa computer-use run <uuid>` (via AppleScript on static ASCII ID only — **zero spoken text interpolated into AppleScript or shell strings**, **zero prompt exposed in `ps`**, never `-p` because native `computer-use` requires an interactive session).
   - `pa computer-use run <uuid>` reads and consumes the `kv_state` entry and `exec`s `claude --model <configuredOpus> -- <prompt>` inside a clean env (`buildProviderEnv("claude_cli")`) at the configured `cwd`.
2. **Thread or Project Alias Prefix:**
   - Matches `thread <query>[,|:] <message>` OR `<alias>[,|:] <message>` matching any `route.id`, `route.name`, or `route.tags` (longest match wins).
   - **If `t3_webhook_url` is configured in the Keychain vault:**
     - Computes JSON payload `{ event: "voice_dispatch", replay_key: uuid, target_thread_query, project_hint: route?.t3_project_hint, root_path: route?.root_path, message }`.
     - Sends HTTPS/loopback POST with single HMAC header `X-PA-Signature: sha256=<hex(HMAC-SHA256(t3_webhook_secret, rawBody))>` (failing closed if `t3_webhook_secret` is unset).
     - Returns status `"queued"` (reflecting T3 webhook's async queue semantics).
   - **If `t3_webhook_url` is unset:**
     - Stores `{ prompt, cwd: route.root_path, created_at }` in `kv_state` and opens `Terminal.app` running `pa computer-use run <uuid>` directly at the target repo root.
3. **General Fallback:**
   - Forwards unmatched commands to T3 webhook (if configured) or opens interactive Claude in `Terminal.app` at `roots.privat`.

---

## 2. Call-Safe Talk-Back TTS Engine (`packages/backend/src/voice/talkback.ts`)

> Note: Talk-Back supports `macos_say` and `elevenlabs` for v1.0 TTS output (Soniox TTS is deferred post-v1).

### Trigger Modes & Non-Blocking Claude `Stop` Hook

- Config has one clear policy pair:
  - `talkback.mode`: `"speak" | "toast" | "off"` (controls in-app pipeline completions).
  - `talkback.hook_mode`: `"toast" | "speak" | "off"` (default `"toast"`, preventing multi-session chatter during parallel Claude work).
- **`pa talkback --from-hook`:**
  1. Exit `0` immediately if `process.env.PA_TALKBACK_SUPPRESS === "1"`.
  2. Read hook stdin JSON (`{ session_id, last_assistant_message, stop_hook_active }`). Exit `0` if `stop_hook_active === true` or `last_assistant_message` is empty.
  3. Exit `0` quietly if `talkback.hook_mode === "off"` or `pa.sock` is unreachable.
  4. Send `POST /api/talkback/hook` over `pa.sock` with a hard `200ms` timeout and exit `0` immediately so Claude Code turns never stall.
  5. Backend deduplicates `(session_id, sha256(last_assistant_message))` via `kv_state` (`10m` TTL) before acting.

### Speech Distiller

1. Strip fenced code blocks, Markdown link URLs, tables, and directory prefixes.
2. If `<= 280` chars of clean prose, speak directly with zero LLM call.
3. Otherwise invoke `complete("private_content", "speech_distill", prompt, DistillSchema, 8000)` to produce `distill_max_sentences` (`3`) concise spoken sentences; fall back deterministically to the first 2 cleaned sentences on error or timeout.

### Live Call-Safety Guard & Serialized Playback Queue

- Single in-process async FIFO playback queue inside `pa-backend` (no SQLite lock).
- **Pre-Play + Active Guard:** Immediately before starting audio (both automatic `speak` AND manual **`[Listen]`** clicks):
  1. Check `talkback.mode === "off"`, active dictation session state (`recording`/`finishing`), AND `macos-helper mic-in-use` (CoreAudio `kAudioDevicePropertyDeviceIsRunningSomewhere`, detecting Zoom/Meet/FaceTime/OpenWhispr calls).
  2. If muted, recording, or mic-in-use -> persist to `deferred_talkbacks` and emit SSE `inbox.updated` (showing a silent Floating Toast with **`[Listen]`**).
  3. While audio is playing (`say` or `afplay`), hold a handle to the child process and kill it immediately (`SIGKILL`) if dictation starts.
- **TTS Providers (`60s` max timeout):**
  - `macos_say`: pipes `spoken_text` via **`stdin`** to `/usr/bin/say` (never passes spoken text as CLI argv!).
  - `elevenlabs`: `POST https://api.elevenlabs.io/v1/text-to-speech/<voice_id>` with `xi-api-key` from `SecretStore` -> temp `.mp3` (`0600`) -> `/usr/bin/afplay` -> unlink in `finally`.
