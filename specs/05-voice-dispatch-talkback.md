# 05 — Voice Dispatch, Interactive Computer-Use & Call-Safe Talk-Back TTS

## 1. Voice Dispatcher (`packages/backend/src/voice/dispatch.ts`)

Triggered via:
- Dictation mode `Assistant Command` (`output_mode: "voice_dispatch"`),
- Dedicated voice hotkey (`config.voice.hotkey`, default `CommandOrControl+Alt+Space`),
- Dashboard Voice test box (`POST /api/voice/dispatch`), or
- CLI `pa voice listen [--text "..."]`.

### Deterministic Prefix Router (English & German, Case-Insensitive)

1. **Computer-Use Prefix:**
   - Strips optional filler (`"hey"`, `"ok"`). Matches if first token belongs to `config.voice.computer_use_prefixes` (`computer`, `screen`, `desktop`, `bildschirm`) followed by `,`, `:`, or whitespace.
   - **Critical Constraint:** Claude Code's built-in `computer-use` MCP server is explicitly unavailable in `-p` headless mode and requires a live interactive session with macOS Accessibility + Screen Recording permissions.
   - **Execution:** Strips `ANTHROPIC_API_KEY` when `auth_mode === "subscription"`, posts an on-screen HUD alert (`"Opening interactive Claude Computer-Use..."`) *before* focusing a window, and launches/targets an interactive `claude --model claude-opus-5-5` session via `config.voice.computer_use_launcher` (`terminal`, `ghostty`, or `tmux` session using `send-keys -l`).
2. **Thread or Project Alias Prefix:**
   - Matches `thread <query>[,|:] <message>` OR `<alias>[,|:] <message>` matching any `route.id`, `route.name`, or `route.tags` (longest match wins).
   - If `providers.t3_webhook?.enabled === true`: sends HMAC-SHA256 signed JSON `{ event: "voice_dispatch", target_thread_query, project_route, message }` so T3 Code searches (`t3_thread_search`) and routes (`t3_thread_send` or `t3_thread_launch`) on your Claude subscription.
   - Otherwise runs `ProviderFailoverChain` in `route.root_path` (or general `privat_root` if unmatched) with repo context (`.meetings/`, `.todos/`, `timeline`).
3. **General Fallback:**
   - Unmatched commands dispatch as a general assistant request through `t3_webhook` (if enabled) or `ProviderFailoverChain`.

---

## 2. Call-Safe Talk-Back TTS Engine (`packages/backend/src/voice/talkback.ts`)

> Note: **Soniox** is Speech-to-Text (STT) only. Outgoing Talk-Back audio uses a pluggable `TtsProvider` (`macos_say`, `elevenlabs`, or `local_cmd`).

### Trigger Sources

1. **Claude Code `Stop` Hook (`pa talkback --from-hook`):** Reads hook JSON from `stdin` (`{ session_id, last_assistant_message, stop_hook_active, cwd }`). Immediately exits `0` when `stop_hook_active === true` or `last_assistant_message` is empty so hooks never loop.
2. **In-App Pipelines:** Called when meeting sync, triage, or voice dispatch finishes (`POST /api/talkback/speak`).

### Speech Distiller

1. Strip fenced code blocks, Markdown link URLs, table syntax, and long directory paths (preserving basenames).
2. If <= 280 chars of plain prose, use verbatim without an LLM call.
3. Otherwise summarize into `distill_max_sentences` (`3`) concise spoken sentences via `ProviderFailoverChain` (`taskRole: "speech_distill"`), falling back deterministically to the first 2 cleaned sentences on provider error/timeout.

### Active-Call & Mute Guard

Before emitting sound:
1. Check `runtime_flags` (`talkback_muted = "1"`).
2. If `mute_during_calls === true`, check BOTH:
   - Live OpenWhispr recording PIDs in `sidecar_pids_dir` (`process.kill(pid, 0)`), AND
   - Active in-app dictation session (`dictationSession.isActive()`).
3. **If muted or active call/dictation:**
   - Suppress audio completely.
   - Save entry to `deferred_talkbacks`.
   - Emit SSE `talkback.deferred` -> Desktop App displays a silent Floating Action Toast with **`[Listen]`** (`POST /api/talkback/:id/play` or `pa talkback play <id>`).

### Serialized `TtsProvider` Playback

- Acquires SQLite lease lock `audio_playback` (`120s` TTL) so concurrent completions play sequentially without audio overlap.
- Providers:
  - `macos_say`: `say [-v <macos_voice>] <text>` (zero-dependency offline default).
  - `elevenlabs`: `POST https://api.elevenlabs.io/v1/text-to-speech/<voice_id>` with `xi-api-key` from `SecretStore` -> temp `.mp3` (`0600`) -> `afplay` -> unlink in `finally`.
  - `local_cmd`: executes `config.talkback.local_cmd.command` piping `spoken_text` via `stdin`.
