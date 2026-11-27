# 05 — Voice Dispatch, Launcher & Call-Safe Talk-Back

## 1. Voice Dispatcher (`packages/backend/src/voice/dispatch.ts`)

Triggered via Dictation `Assistant Command` mode (`output: "voice_dispatch"`), dedicated voice hotkey (`voice.hotkey`, default `CommandOrControl+Shift+A`; failed registration reported in Tray/Settings), Dashboard Voice input, or `pa voice dispatch --text "..."`.

### Deterministic Prefix Router (English & German, Case-Insensitive)

Strip optional `"hey"` / `"ok"`, then evaluate in order (`"hey"` and `"ok"` are reserved in `DISPATCH_RESERVED_WORDS`):

1. **Computer-Use Prefix (`config.voice.computer_use_prefixes`, default `DEFAULT_COMPUTER_USE_PREFIXES`, immediately followed by `,` or `:`):**
   - Requiring `,` or `:` prevents accidental launches on prose such as *"Screen recording is broken"*.
   - Verifies `claude` CLI availability and notes `Terminal.app` TCC readiness (`Accessibility` / `Screen Recording`; `/mcp` `computer-use` enabled by user).
   - Backend stores `{ argv: [anthropic.cli_path, "--model", anthropic.model, "--", prompt], cwd: config.roots.privat, expiresAt: now + 300_000 }` **in memory** under a random UUID.
   - Emits `hud.alert`, then launches `Terminal.app` via AppleScript running the single-quoted **absolute `pa` path** (`'<paBin>' voice launch <uuid>`), guaranteeing zero spoken text enters AppleScript or shell commands.
   - `pa voice launch <uuid>` consumes the one-shot entry via `POST /api/voice/launch/:id/consume` (`VoiceLaunchConsumeResponseSchema`), changes directory to `cwd`, and `exec`s `argv[0]` with `argv.slice(1)` under the user's normal shell env (preserving `SSH_AUTH_SOCK`, `GH_TOKEN`, etc. while leaving `PA_TALKBACK_SUPPRESS` unset).
2. **Thread or Project Alias Prefix:**
   - Matches `thread <query>[,|:] <message>` OR `<alias>[,|:] <message>` against unified unique route aliases (`route.id`, `route.name`, `route.tags`; longest match wins).
   - **If `t3_webhook_url` is configured:** POSTs JSON `{ event: "voice_dispatch", replayKey: uuid, timestamp: Date.now(), target_thread_query, project_hint: route?.t3_project_hint, root_path: route?.root_path, message }` with HMAC `X-PA-Signature: sha256=<hex(HMAC-SHA256(t3_webhook_secret, rawBody))>` (failing closed if secret unset), returning `"queued"`.
   - **If `t3_webhook_url` is unset:** If a route matched (by alias or unique `thread <query>`), launches interactive `Terminal.app` Claude at `route.root_path` via `'<paBin>' voice launch <uuid>`. Unmatched `thread <query>` without webhook emits a clear `hud.alert`.
3. **General Fallback:** Forwards unmatched commands to T3 webhook (if configured) or launches interactive `Terminal.app` Claude at `roots.privat`.

---

## 2. Call-Safe Talk-Back TTS Engine (`packages/backend/src/voice/talkback.ts`)

> Supports `macos_say` and `elevenlabs` for v1.0 TTS output (Soniox TTS deferred post-v1).

### Policies, Hook Installation & Entrypoints

- `talkback.pipeline`: `"speak" | "toast" | "off"` (default `"speak"` — automatic in-app completions sent to `POST /api/talkback/speak`).
- `talkback.hooks`: `"toast" | "speak" | "off"` (default `"toast"` — automatic Claude `Stop` hook completions sent to `POST /api/talkback/hook`).
- **`POST /api/system/install-cli` / `pa hooks install`:** Installs `~/.local/bin/pa` symlink and idempotently registers `~/.claude/settings.json` `Stop` hook invoking the resolved absolute `pa` binary path (`"<absPaBin>" talkback --from-hook`), so Claude finds `pa` regardless of `PATH`.
- **`pa talkback --from-hook` (zero-config thin client):**
  1. Exits `0` immediately if `process.env.PA_TALKBACK_SUPPRESS === "1"`.
  2. Parses `stdin` hook JSON (`TalkbackHookSchema`); exits `0` if `stop_hook_active === true` or `last_assistant_message` is blank.
  3. Sends `POST /api/talkback/hook` over `pa.sock` (`200ms` timeout) and exits `0` unconditionally.
  4. Backend deduplicates `(session_id, sha256(last_assistant_message))` in memory (`10m` TTL) and applies the Policy Table below.

### Policy Matrix & Serialized Playback Queue

| Trigger | Policy `off` | Policy `toast` | `speak`, other mic free | `speak`, other mic busy | Dictating |
| --- | --- | --- | --- | --- | --- |
| Automatic (`pipeline` via `/speak` or `hooks` via `/hook`) | drop | defer (`raw_text`, `spoken_text = NULL`) | distill + play | defer (`raw_text`, `spoken_text = NULL`) | defer (`raw_text`, `spoken_text = NULL`) |
| Manual `[Listen]` (`/play`) | play | play | play | play | `409 CONFLICT` |

- **Lazy Speech Distiller:** Automatic `"toast"` / deferred items store cleaned `raw_text` with `spoken_text = NULL`. When spoken automatically or via manual **`POST /api/talkback/:id/play`**, strips code blocks/URLs/tables/long paths; uses cleaned prose directly if `<= 280` chars, else calls `complete("speech_distill", ..., DistillSchema, 8000)` (fallback: first `config.talkback.distill_max_sentences` sentences). `/play` caches `spoken_text` and sets `resolved_at = now` + emits `inbox.updated` **only after playback completes cleanly**.
- **Preemption & Providers:** CoreAudio mic-busy check uses `macos-helper mic-in-use` (`mute_during_calls === true`, any non-PA `activeBundleIds`). Running `say` / `afplay` holds its handle (`60s` max timeout) and `SIGKILL`s if dictation starts. `macos_say` reads `spoken_text` from `stdin`; `elevenlabs` writes `0600` temp `.mp3` -> `afplay` -> unlinks in `finally`.
- **Dismiss (`POST /api/talkback/:id/dismiss`):** Sets `deferred_talkbacks.resolved_at = now` and emits `inbox.updated`.
