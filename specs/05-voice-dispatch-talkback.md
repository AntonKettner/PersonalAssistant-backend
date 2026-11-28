# 05 — Voice Dispatch, Launcher & Call-Safe Talk-Back

## 1. Voice Dispatcher (`packages/backend/src/voice/dispatch.ts`)

Triggered via the OpenWhispr PA **Command** push-to-talk hotkey ([07 §5](./07-openwhispr-fork.md)) or `pa voice dispatch --text "..."`.

### Deterministic Prefix Router (English & German, Case-Insensitive)

Strip optional `"hey"` / `"ok"`, then evaluate in order (`"hey"` and `"ok"` are reserved in `DISPATCH_RESERVED_WORDS`):

1. **Computer-Use Prefix (`config.voice.computer_use_prefixes`, default `DEFAULT_COMPUTER_USE_PREFIXES`, immediately followed by `,` or `:`):**
   - Requiring `,` or `:` prevents accidental launches on prose such as *"Screen recording is broken"*.
   - Verifies `claude` CLI availability and notes `Terminal.app` TCC readiness (`Accessibility` / `Screen Recording`; `/mcp` `computer-use` enabled by user).
   - Backend stores `{ argv: [anthropic.cli_path, "--model", anthropic.model, "--", prompt], cwd: config.roots.privat, expiresAt: now + 300_000 }` **in memory** under a random UUID.
   - Emits `hud.alert`, then launches `Terminal.app` via AppleScript running the single-quoted **absolute `pa` path** (`'<paBin>' voice launch <uuid>`), guaranteeing zero spoken text enters AppleScript or shell commands.
   - `pa voice launch <uuid>` consumes the one-shot entry via `POST /api/voice/launch/:id/consume` (`VoiceLaunchConsumeResponseSchema`), changes directory to `cwd`, and `exec`s `argv[0]` with `argv.slice(1)` under the user's normal shell env (preserving `SSH_AUTH_SOCK`, `GH_TOKEN`, etc. while leaving `PA_TALKBACK_SUPPRESS` unset).
2. **T3 Code Thread Targets (`packages/backend/src/threads/`, when the `t3` CLI resolves):** Voice commands attach to an existing or a new **T3 Code thread**; PA is only the bridge (no second agent runtime, no writes to T3 state).
   - **CLI wrapper (`t3.ts`):** `threads.t3_cli` (default `t3`, resolved like other CLIs), allowlisted child env, `--base-dir <threads.t3_base_dir>` on every call when set. Calls: `thread list --project <id> --json`, `thread show <id> --messages N --json`, `thread send <id> - --json`, `thread start <projectId> - --json`, `project add <root>`; argv only, spoken text only via stdin, Zod-validated JSON, per-call timeouts (8 s reads), at most 2 concurrent processes.
   - **Project binding (`binding.ts`):** canonical PA roots (`roots.privat` + every route `root_path`, realpath'd, deduplicated) bind to the T3 project whose `workspace_root` equals the root exactly, read **read-only** from `threads.t3_state_db` (default `<t3_base_dir or ~/.t3>/userdata/statev2.sqlite`, `projection_projects` rows with `deleted_at IS NULL AND archived_at IS NULL`). Schema drift, unreadable DB or several projects for one root -> `unverified` (thread features off for that root); an enclosing project never counts. A `missing` root runs `t3 project add <root>` on first use, then re-reads.
   - **Index (`service.ts`):** background refresher (30 s TTL) per bound project; dispatch only reads the cached index.
   - **Target selection** (after the unchanged computer-use prefix): `thread <query>[,:]` -> unique title match (exact title wins, else unique substring; none/ambiguous -> `rejected` listing up to 5 candidates); `weiter|continue|noch was` + `,`/`:` -> current voice target (pinned target, else the last thread a voice command reached; none -> `rejected`); route alias prefix -> new thread in that route's root; otherwise the pinned voice target, else a new thread in `roots.privat`. Sends validate `thread.projectId == bound id` of its root. `weiter`, `continue` and `noch` are reserved words.
   - **Delivery semantics:** thread dispatch deadline 10 s (the app bridge waits 12 s). Failures before submission (CLI missing, T3 not running, explicit CLI error, binding) -> `rejected`, or the legacy path below when T3 Code is not running (message prefixed "T3 Code not running — "). After submission (timeout, disconnect, malformed ack) -> `unknown` with "may have been delivered — check Threads": no webhook replay; the app copies the text to the clipboard (a copy is not a resend).
   - **Response:** `VoiceDispatchResponseSchema` gains status `unknown` and `thread?: { id, title, root, created }` (`root` canonical, no `~`). New threads are titled like T3 (first message line, ≤ 80 chars).
   - **Threads API:** `GET /api/threads` (roots -> binding, threads with status/title/updatedAt/pinned/category, categories, voice target), `GET /api/threads/:id` (`thread show`; status from `status` + `pendingRequestCount`, unknown -> `idle`), `POST /api/threads/:id/messages {text}`, `POST /api/threads {root, text}`, `PUT /api/threads/voice-target {threadId | null}`, categories `GET/POST/PATCH/DELETE /api/thread-categories`, `PUT /api/threads/:id/category {categoryId | null}` (`409` for a category of another project). State: `thread_categories(id, project_id, name, sort_order)`, `thread_category_assignments(thread_id, category_id, project_id)`; unassigned threads show as "Uncategorized".
3. **Legacy Path (no `t3` CLI, or T3 Code not running):** Matches `thread <query>[,|:] <message>` OR `<alias>[,|:] <message>` against unified unique route aliases (`route.id`, `route.name`, `route.tags`; longest match wins).
   - **If `t3_webhook_url` is configured:** POSTs JSON `{ event: "voice_dispatch", replayKey: uuid, timestamp: Date.now(), target_thread_query, project_hint: route?.t3_project_hint, root_path: route?.root_path, message }` with HMAC `X-PA-Signature: sha256=<hex(HMAC-SHA256(t3_webhook_secret, rawBody))>` (failing closed if secret unset), returning `"queued"`.
   - **If `t3_webhook_url` is unset:** If a route matched (by alias or unique `thread <query>`), launches interactive `Terminal.app` Claude at `route.root_path` via `'<paBin>' voice launch <uuid>`. Unmatched `thread <query>` without webhook emits a clear `hud.alert`. Unmatched commands go to the webhook or a Terminal Claude at `roots.privat`.

---

**Child processes:** every process PA spawns (`t3`, `claude`, `codex`, `git`, login shell, `osascript`, `macos-helper`) gets the allowlisted environment from `PROVIDER_ENV_ALLOWLIST` (`buildChildEnv` / `buildProviderEnv`), never app keys or test variables.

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
