# 05 — Voice Dispatch, Computer-Use & Call-Safe Talk-Back

## 1. Voice Dispatcher (`packages/backend/src/voice/dispatch.ts`)

Triggered via Dictation `Assistant Command` mode (`output: "voice_dispatch"`), dedicated voice hotkey (`voice.hotkey`, default `CommandOrControl+Shift+A`; failed `globalShortcut.register` reported visibly in Tray/Settings), Dashboard Voice input, or `pa voice dispatch --text "..."`.

### Deterministic Prefix Router (English & German, Case-Insensitive)

Strip optional `"hey"` / `"ok"`, then evaluate in order:

1. **Computer-Use Prefix (`computer`, `screen`, `desktop`, `bildschirm` + `,`/`:`/whitespace):**
   - Verifies `claude` CLI is installed and notes Terminal TCC readiness (`Accessibility` / `Screen Recording` on `Terminal.app`; Claude Code `/mcp` `computer-use` enabled by user).
   - Stores `{ prompt, cwd: roots.privat, expiresAt: now + 300_000 }` **in memory** inside `pa-backend` under a random UUID.
   - Emits `voice.hud_alert`, then launches `Terminal.app` via AppleScript running the single-quoted **absolute bundled `pa` path** (`'<paBin>' computer-use run <uuid>`), guaranteeing zero spoken text is ever interpolated into AppleScript or shell commands.
   - `pa computer-use run <uuid>` fetches and consumes the payload via `POST /api/voice/computer-use/:id/consume` over `pa.sock`, then `exec`s `claude --model <configuredOpus> -- <prompt>` using `buildProviderEnv({ suppressTalkback: false })` at `cwd`.
2. **Thread or Project Alias Prefix:**
   - Matches `thread <query>[,|:] <message>` OR `<alias>[,|:] <message>` matching any `route.id`, `route.name`, or `route.tags` (longest match wins).
   - **If `t3_webhook_url` is set in Keychain vault:** POSTs JSON `{ event: "voice_dispatch", replayKey: uuid, timestamp: Date.now(), target_thread_query, project_hint: route?.t3_project_hint, root_path: route?.root_path, message }` with HMAC header `X-PA-Signature: sha256=<hex(HMAC-SHA256(t3_webhook_secret, rawBody))>` (failing closed if `t3_webhook_secret` is unset), returning status `"queued"`.
   - **If `t3_webhook_url` is unset:** If a route matched (by alias or unique `thread <query>` match against routes), opens interactive `Terminal.app` Claude at `route.root_path` via `<paBin> computer-use run <uuid>`. For unmatched `thread <query>` without a webhook, surfaces a clear `voice.hud_alert` explaining that T3 webhook setup is required for arbitrary thread names.
3. **General Fallback:** Forwards unmatched commands to T3 webhook (if configured) or opens interactive `Terminal.app` Claude at `roots.privat`.

---

## 2. Call-Safe Talk-Back TTS Engine (`packages/backend/src/voice/talkback.ts`)

> Supports `macos_say` and `elevenlabs` for v1.0 TTS output (Soniox TTS deferred post-v1).

### Policies & Non-Blocking Claude `Stop` Hook

- `talkback.mode`: `"speak" | "toast" | "off"` (in-app pipeline completions).
- `talkback.hook_mode`: `"toast" | "speak" | "off"` (default `"toast"`, preventing multi-session chatter during parallel Claude runs).
- **`pa talkback --from-hook` (zero-config thin client):**
  1. Exits `0` immediately if `process.env.PA_TALKBACK_SUPPRESS === "1"`.
  2. Parses `stdin` hook JSON (`TalkbackHookSchema`); exits `0` if `stop_hook_active === true` or `last_assistant_message` is empty.
  3. Sends `POST /api/talkback/hook` over `pa.sock` with a hard `200ms` timeout and exits `0` immediately (exiting quietly if `pa.sock` is unreachable).
  4. Backend returns `204` if `hook_mode === "off"`, deduplicates `(session_id, sha256(last_assistant_message))` in memory (`10m` TTL), then routes via `hook_mode` (`"toast"` defers directly to `deferred_talkbacks`; `"speak"` runs distiller + call-safe queue).

### Speech Distiller

Strips code blocks, URLs, tables, and long paths. Uses cleaned prose directly when `<= 280` chars; otherwise calls `complete("untrusted_content", "speech_distill", prompt, DistillSchema, 8000)` with deterministic fallback to the first 2 cleaned sentences on error or cooldown.

### Input-Scope Call Guard & Serialized Playback Queue

Single in-process async FIFO audio queue inside `pa-backend`:
- **Pre-Play Guard (applied to automatic `speak` AND manual `[Listen]`):**
  1. Check `talkback.mode === "off"`, active dictation session state (`recording`/`finishing`), AND (when `config.talkback.mute_during_calls === true`) `macos-helper mic-in-use` (CoreAudio **input-scope** check — speakers/music/TTS never trigger false positives).
  2. When blocked: automatic `speak` inserts into `deferred_talkbacks` and emits `inbox.updated` (Floating Toast with **`[Listen]`**); manual **`POST /api/talkback/:id/play`** returns `{ played: false, deferred: true }` **without duplicating** the row.
  3. While `say` / `afplay` is running (`60s` max timeout), hold its child handle and `SIGKILL` immediately if dictation begins.
- **Dismiss (`POST /api/talkback/:id/dismiss`):** Sets `deferred_talkbacks.resolved_at = now` and emits `inbox.updated`.
- **TTS Providers:** `macos_say` pipes `spoken_text` via **`stdin`** to `/usr/bin/say` (never argv); `elevenlabs` streams API audio to `0600` temp `.mp3` -> `/usr/bin/afplay` -> unlink in `finally`.
