# 04 — Spokenly Voice Dispatch & Call-Safe Talk-Back TTS

## 1. Spokenly Voice Dispatcher (`src/voice/dispatch.ts`)

### Capture Entry Point

- Hammerspoon binds a non-conflicting global hotkey (default `ctrl+alt+space`, leaving existing `ctrl+alt+v` Clipboard Joiner untouched) to launch `pa voice listen`.
- `pa voice listen [--text "..."]`:
  - If `--text` is provided, skips Spokenly recording (enables deterministic testing and terminal scripting).
  - Otherwise checks that `config.voice.spokenly_cli` (default `spokenly`) exists on `PATH` / configured absolute path. If missing, shows a clear Hammerspoon alert & CLI error instructing the user to enable *Spokenly Settings -> Privacy & Updates -> Install CLI*.
  - Runs `spokenly ask "Voice command for PersonalAssistant"` and captures trimmed stdout. Exits cleanly with code `0` if cancelled/empty.

### Deterministic Prefix Router

Normalize leading text (trim, strip leading punctuation, case-insensitive, English + German keywords):

1. **Computer-Use Route:**
   - Matches if first word (ignoring optional `"hey"` / `"ok"`) is in `config.voice.computer_use_prefixes` (default: `["computer", "screen", "desktop", "bildschirm"]`), followed by `:` or `,` or whitespace.
   - Strip prefix -> extract `prompt`.
   - **Constraint Enforcement:** Native Claude Code `computer-use` MCP is **disabled in `-p` headless mode** and requires a visible interactive session with macOS Accessibility + Screen Recording permissions.
   - **Execution (`launchComputerUse(prompt)`):**
     - Strip `ANTHROPIC_API_KEY` via `buildClaudeEnv()` when `auth_mode === "subscription"`.
     - Trigger a Hammerspoon HUD notice (`"Opening interactive Claude Computer-Use..."`) before focusing a terminal window so screen control never surprises the user.
     - Based on `config.voice.computer_use_launcher`:
       - `tmux`: if `tmux has-session -t <tmux_session>` exists, send prompt via `tmux send-keys` with literal quoting (`-l`) + Enter; otherwise create detached/attached session running `claude --model <synthesis_model>` and send the prompt.
       - `terminal` / `ghostty`: launch a dedicated interactive window running `claude --model <synthesis_model> <quotedPrompt>` (so the user sees tool prompts and can hit `Esc` immediately).

2. **Explicit Thread / Project Route:**
   - **Explicit thread command:** Matches `thread <query>[,|:] <message>` (or German `thread <query>...`). Extracts `query` + `message`.
   - **Project prefix:** Matches `<alias>[,|:] <message>` where `<alias>` matches any `route.id`, `route.name`, or `route.tags` (case-insensitive longest-prefix match).
   - **Execution (`dispatchToProjectOrThread`):**
     - If `t3_webhook?.enabled === true`: POST signed JSON `{ event: "voice_dispatch", target_thread_query, project_route, message }` to T3 Code webhook, which uses T3's `t3_thread_search` + `t3_thread_send` (or `t3_thread_launch` in `route.root_path`) using the user's Claude Opus subscription.
     - Otherwise (local CLI mode): if a matching `ProjectRoute` was found, run `claude -p --model <synthesis_model>` inside `route.root_path` (with `.meetings/`, `.todos/`, `timeline` context) via `buildClaudeEnv()`, and route output through Talk-Back.

3. **General Fallback:**
   - Any unmatched voice command either forwards to `t3_webhook` with `target_thread_query: null` (creating a fresh general Opus thread) or runs `claude -p --model <synthesis_model>` in `config.privat_root` / prints an actionable prompt if no context matched.

---

## 2. Call-Safe Talk-Back Engine (`src/voice/talkback.ts`)

> Note: **Soniox** is a Speech-to-Text (STT) engine, not Text-to-Speech (TTS). Talk-Back uses a pluggable `TtsProvider` for outgoing audio.

### Trigger Sources

1. **Claude Code `Stop` Hook (`pa talkback --from-hook`):**
   - Reads Claude Code hook JSON from `stdin` (`{ session_id, transcript_path, last_assistant_message, stop_hook_active, cwd }`).
   - Checks `stop_hook_active === true` or empty `last_assistant_message` -> exits `0` immediately to avoid hook loops.
   - Spawns detached/background playback or returns within hook timeout without blocking Claude's response.
2. **Direct Pipeline Call (`speakResult({ source, title, rawText })`):**
   - Called at the end of OpenWhispr synthesis, triage creation, or voice dispatch.

### Speech Distiller

Raw markdown, diffs, tables, and code blocks are terrible when read aloud.
1. Strip fenced code blocks (` ```...``` `), markdown links (`[text](url)` -> `text`), table pipes, and file paths down to basenames.
2. If text is already `<= 280` chars and clean prose, speak directly with zero extra LLM latency.
3. Otherwise invoke a fast distillation call (`classifier_model`, timeout `15s`) producing `distill_max_sentences` (default `3`) plain spoken sentences: *what finished, key outcome, and whether user input is required*. Fall back deterministically to the first 2 cleaned sentences if the distiller fails or times out.

### Active-Call & Mute Guard

Before playing any audio:
1. Check `runtime_flags` in `state.db` for `talkback_muted = "1"` (`pa mute` / `pa unmute`).
2. If `config.talkback.mute_during_calls === true`, check `openwhispr.sidecar_pids_dir` for any live PID (`process.kill(pid, 0)` succeeds).
3. **When muted or in an active recording:**
   - Do **NOT** play audio over the user's microphone/speakers.
   - Insert row into `deferred_talkbacks` (`id`, `source`, `title`, `spoken_text`, `created_at`).
   - Enqueue a silent Hammerspoon notification with a **`Listen`** action button (`pa talkback play <id>`).

### `TtsProvider` & Serialized Playback Queue

- **Locking:** Acquire `run_locks` key `audio_playback` (lease `120s`) before starting speech synthesis/playback (waiting briefly in a small retry loop if another thread finished simultaneously) so two responses never talk over each other.
- **Providers:**
  - `macos_say` (default, zero API keys): `say [-v <macos_voice>] <text>`
  - `elevenlabs`: POST `https://api.elevenlabs.io/v1/text-to-speech/<voice_id>` with `xi-api-key` from `process.env[api_key_env]` -> stream/write temp `.mp3` (`0600`) -> play via `afplay` -> unlink temp file in `finally`.
  - `local_cmd`: executes configured `command` array passing `spoken_text` via `stdin` (supports Kokoro, Piper, Qwen3-TTS, etc.).
