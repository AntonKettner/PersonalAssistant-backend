# 01 — Configuration, Security Guards, Middleware & SQLite State

## 1. Runtime Directory Layout

Resolved in order: explicit override -> XDG base -> default macOS home directory:

- **Config dir (`PA_CONFIG_DIR` -> `$XDG_CONFIG_HOME/personal-assistant` -> `~/.config/personal-assistant`, mode `0700`):**
  - `config.yaml` (`0600`)
  - `routes.yaml` (`0600`)
  - `secrets.enc` (`0600`, Electron `safeStorage` encrypted JSON blob; never plain YAML)
- **State dir (`PA_STATE_DIR` -> `$XDG_STATE_HOME/personal-assistant` -> `~/.local/state/personal-assistant`, mode `0700`):**
  - `state.db` (`0600`, `bun:sqlite` WAL)
  - `runtime.json` (`0600`, `{ pid, port, token, started_at }` written by running backend so CLI `pa` attaches cleanly; unlinked on clean shutdown)
  - `inbox/`, `backups/<run_id>/`, `notify-queue/`, `logs/`

All paths in `config.yaml` and `routes.yaml` expand leading `~/` to `os.homedir()`.

---

## 2. Shared Zod Schemas (`packages/shared/src/schemas.ts`)

Zero `any` across the workspace. Every config file, route, API request/response, and SSE/WS event is defined once in `packages/shared`.

### `ConfigSchema`

```ts
export const DictationModeSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
  name: z.string().min(1),
  stt_model: z.string().min(1).default("stt-rt-v6"),
  ai_cleanup: z.boolean().default(false),
  system_prompt: z.string().default(""),
  output_mode: z.enum([
    "paste_at_cursor",
    "paste_and_send",
    "copy_clipboard",
    "history_only",
    "voice_dispatch",
  ]).default("paste_at_cursor"),
  smart_spacing: z.boolean().default(true),
  smart_capitalization: z.boolean().default(true),
  app_bundle_ids: z.array(z.string()).default([]),
  shortcut: z.string().optional(),
});

export const WordReplacementSchema = z.object({
  from: z.string().min(1),
  to: z.string(),
  case_sensitive: z.boolean().default(false),
});

export const ProviderEntrySchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
  label: z.string().min(1),
  kind: z.enum(["gemini_cli", "claude_cli", "codex_cli", "ollama", "mock"]),
  model: z.string().min(1).optional(),
  fast_model: z.string().min(1).optional(),
  auth_mode: z.enum(["subscription", "api", "local"]).default("subscription"),
  cli_path: z.string().min(1).optional(),
  api_key_env: z.string().min(1).optional(),
  base_url: z.string().url().optional(),
  timeout_sec: z.number().int().min(10).max(900).default(300),
  enabled: z.boolean().default(true),
});

export const ConfigSchema = z.object({
  version: z.literal(1),
  allowed_roots: z.array(z.string().min(1)).min(1),
  privat_root: z.string().min(1),
  projects_root: z.string().min(1),
  self_label: z.string().min(1).default("Me"),
  app: z.object({
    open_at_login: z.boolean().default(true),
    show_in_dock: z.boolean().default(false),
    sound_cues: z.boolean().default(true),
    pause_media_on_dictate: z.boolean().default(false),
  }),
  dictation: z.object({
    enabled: z.boolean().default(true),
    stt_provider: z.enum(["soniox", "fallback"]).default("soniox"),
    region: z.enum(["us", "eu", "jp", "in"]).default("us"),
    model: z.string().min(1).default("stt-rt-v6"),
    streaming_enabled: z.boolean().default(true),
    languages: z.array(z.string().min(2)).min(1).default(["en", "de"]),
    custom_terms: z.array(z.string().min(1)).default([]),
    enable_endpoint_detection: z.boolean().default(true),
    fallback_provider: z.enum(["apple_speech", "mock", "none"]).default("none"),
    default_mode_id: z.string().min(1).default("clean-prose"),
    hotkey: z.string().min(1).default("CommandOrControl+Shift+Space"),
    mic_device_id: z.string().min(1).default("default"),
    smart_spacing: z.boolean().default(true),
    smart_capitalization: z.boolean().default(true),
    ws_url_override: z.string().url().optional(),
    rest_url_override: z.string().url().optional(),
    word_replacements: z.array(WordReplacementSchema).default([]),
    modes: z.array(DictationModeSchema).min(1),
  }),
  providers: z.object({
    cooldown_sec: z.number().int().min(5).default(60),
    quota_cooldown_sec: z.number().int().min(30).default(900),
    max_retries_per_provider: z.number().int().min(0).max(3).default(1),
    chain: z.array(ProviderEntrySchema).min(1),
    t3_webhook: z.object({
      enabled: z.boolean().default(false),
      url: z.string().url().optional(),
      secret_env: z.string().min(1).default("PA_T3_WEBHOOK_SECRET"),
      timeout_sec: z.number().int().min(1).default(15),
    }).optional(),
  }),
  openwhispr: z.object({
    enabled: z.boolean().default(true),
    db_path: z.string().min(1),
    meetings_folder: z.string().min(1).default("Meetings"),
    quiet_window_sec: z.number().int().min(10).default(60),
    min_words: z.number().int().min(1).default(50),
    poll_interval_sec: z.number().int().min(2).default(10),
    sidecar_pids_dir: z.string().min(1),
    max_attempts: z.number().int().min(1).max(10).default(3),
  }),
  downloads: z.object({
    enabled: z.boolean().default(true),
    dir: z.string().min(1),
    settle_sec: z.number().int().min(1).default(2),
    reconcile_interval_sec: z.number().int().min(5).default(30),
    ignore_extensions: z.array(z.string()).default([
      ".crdownload", ".part", ".download", ".tmp", ".opdownload",
      ".dmg", ".pkg", ".app", ".iso",
    ]),
    min_confidence: z.number().min(0).max(1).default(0.75),
    max_preview_chars: z.number().int().min(200).max(10000).default(2000),
  }),
  router: z.object({
    min_confidence: z.number().min(0).max(1).default(0.85),
  }),
  talkback: z.object({
    enabled: z.boolean().default(true),
    provider: z.enum(["macos_say", "elevenlabs", "local_cmd"]).default("macos_say"),
    distill_max_sentences: z.number().int().min(1).max(6).default(3),
    mute_during_calls: z.boolean().default(true),
    macos_voice: z.string().min(1).optional(),
    elevenlabs: z.object({
      voice_id: z.string().min(1),
      model_id: z.string().min(1).default("eleven_multilingual_v2"),
    }).optional(),
    local_cmd: z.object({
      command: z.array(z.string().min(1)).min(1),
    }).optional(),
  }),
  voice: z.object({
    hotkey: z.string().min(1).default("CommandOrControl+Alt+Space"),
    spokenly_cli: z.string().min(1).default("spokenly"),
    computer_use_prefixes: z.array(z.string().min(1)).default(["computer", "screen", "desktop", "bildschirm"]),
    computer_use_launcher: z.enum(["tmux", "terminal", "ghostty"]).default("terminal"),
    tmux_session: z.string().min(1).default("pa-computer-use"),
  }),
});
```

Cross-field validation enforced on `loadConfig()`:
- `privat_root` and `projects_root` must resolve inside `allowed_roots`.
- `dictation.default_mode_id` must match an entry in `dictation.modes`.
- `providers.chain` IDs must be unique.
- When `providers.t3_webhook?.enabled === true`, `url` is required and must be `https:` or loopback `http://127.0.0.1|localhost|::1`.
- `talkback.provider === "elevenlabs"` requires `talkback.elevenlabs`; `"local_cmd"` requires `talkback.local_cmd`.

### `RoutesFileSchema` & Atomic Write

- `ProjectRouteSchema`: `id`, `name`, `root_path`, `raw_transcripts_dir`, `notes_dir`, `todos_path`, `timeline_path`, `people`, `keywords`, `domains`, `openwhispr_folders`, `tags`, `download_subdirs`, `default_download_dir`, `t3_project_hint`, `instructions`, `allow_tracked_raw`.
- All relative paths inside a route must pass `resolveSafePath(..., [route.root_path])`, and `route.root_path` must pass `resolveSafePath(..., config.allowed_roots)`.
- `saveRoutes()` and `saveConfig()`: validate with Zod -> write temp file (`0600`) -> re-parse temp file -> `fs.renameSync` atomically under a short lease lock.

---

## 3. Secrets Vault Contract

- `SecretsSchema`: `{ soniox_api_key?: string, elevenlabs_api_key?: string, t3_webhook_secret?: string }`.
- In GUI mode, Electron Main encrypts/decrypts `secrets.enc` via `safeStorage` and syncs decrypted secrets to the backend in memory via `POST /api/secrets/sync` (using the session bearer token immediately after startup and whenever updated in Settings). Secrets never pass through CLI args, `process.env`, `config.yaml`, or renderer GET payloads (renderer receives only `{ soniox_configured: boolean, elevenlabs_configured: boolean, t3_webhook_configured: boolean }`).
- In standalone CLI/test mode without Electron, `SecretStore` falls back to `SONIOX_API_KEY`, `ELEVENLABS_API_KEY`, and `PA_T3_WEBHOOK_SECRET`.

---

## 4. Security & Safety Primitives (`packages/backend/src/core/safety.ts`)

1. `resolveSafePath(candidate, allowedRoots)`: expands `~`, resolves `realpathSync` on nearest existing ancestor and each allowed root, re-appends non-existent tail segments, rejects traversal outside `allowedRoots` (`PathEscapeError`).
2. `assertRawPathGitSafe(targetFilePath, allowTrackedRaw)`: if inside a git worktree and `allowTrackedRaw === false`, runs `git check-ignore -q`; rejects non-zero exit with `GitTrackingSafetyError`.
3. `backupFiles(paths, backupDir)`: copies existing target files before Opus synthesis edits.
4. `buildClaudeEnv(authMode)`: clones `process.env` and deletes `ANTHROPIC_API_KEY` when `auth_mode === "subscription"`.

---

## 5. Middleware Layer (`packages/backend/src/middleware/`)

1. **Loopback Server & Auth (`auth.ts`):**
   - Binds strictly to `127.0.0.1` (port `0` dynamic in Electron, configurable in CLI/tests).
   - Generates a cryptographically random 256-bit hex bearer token per session (`PA_AUTH_TOKEN` override allowed in tests).
   - Requires `Authorization: Bearer <token>` on all `/api/*` and `/ws/*` routes (or `?token=<token>` on SSE/WS browser clients where custom headers aren't supported by `EventSource`/`WebSocket`), except `GET /api/health` which returns `{ ok: true, version, uptime_ms }` without exposing sensitive data.
   - Strict CORS rejecting non-loopback `Origin` headers.
2. **Validation & Error Envelope (`validate.ts`):**
   - `parseJsonBody(req, schema)` returns typed data or uniform `400 { error: { code: "VALIDATION_ERROR", message, details } }`.
   - Logs `{ ts, method, path, status, duration_ms }` without logging headers or secret fields.
3. **Real-Time Event Bus (`events.ts`):**
   - Typed SSE endpoint `GET /api/events` emitting: `dictation.state`, `dictation.tokens`, `dictation.completed`, `meeting.status`, `triage.created`, `download.suggested`, `download.resolved`, `provider.failover`, `talkback.deferred`, `talkback.spoken`.
4. **Multi-Provider Failover & Circuit Breaker Middleware (`failover.ts`):**
   - Normalizes execution behind `LlmProviderRunner`:
     ```ts
     export interface LlmRunOptions {
       taskRole: "classification" | "synthesis" | "dictation_cleanup" | "speech_distill" | "general";
       prompt: string;
       cwd?: string;
       allowedTools?: string[];
       timeoutMs?: number;
       jsonSchemaHint?: string;
       strictOpus?: boolean;
     }
     ```
   - **Error Classifier:** Categorizes provider failures into:
     - `quota_exhausted` (`429`, `RESOURCE_EXHAUSTED`, `quota`, `rate_limit`, `insufficient_quota`, `usage limit`, `credit balance`, `too many requests`) -> opens circuit for `providers.quota_cooldown_sec` (default `900s`).
     - `transient_error` (`timeout`, `5xx`, `ECONNRESET`, `overloaded`) -> retries up to `max_retries_per_provider`, then opens circuit for `providers.cooldown_sec` (default `60s`).
     - `misconfigured` (binary not found, invalid auth) -> opens circuit for `quota_cooldown_sec` and records clear diagnostic.
   - **Execution Order & Protection:**
     - Walks enabled entries in `config.providers.chain` (default: `google` -> `anthropic-opus` -> `codex`).
     - Skips providers whose circuit is `open` and `cooldown_until > now`; probes `half_open` after cooldown expires.
     - On failover from provider A to B, immediately persists `provider_health` update + `failover_events` row, and publishes `provider.failover` on SSE (so when Google runs out of capacity, Anthropic `claude-opus-5-5` takes over automatically and visibly).
     - Exposes `POST /api/providers/test-failover` (injects a synthetic quota error on `google` to verify live transition to `anthropic-opus` without harming real quota) and `POST /api/providers/:id/reset` (manually closes circuit breaker).

---

## 6. SQLite State Schema (`packages/backend/src/state/db.ts`)

`bun:sqlite` with `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;`:

1. `schema_migrations (version PK, applied_at)`
2. `note_sync_state (note_id PK, client_note_id, status, transcript_sha256, content_sha256, last_seen_change_at, routed_project_id, raw_output_path, note_output_path, attempts, next_retry_at, last_error, updated_at)`
3. `triage_items (id PK, note_id, staged_path, summary, draft_todos_json, draft_timeline_json, candidates_json, status, resolved_action, resolved_project_id, created_at, resolved_at)`
4. `download_suggestions (id PK, file_path, file_sha256, file_size, where_from, suggested_project_id, suggested_dest_dir, suggested_filename, confidence, reason, status, created_at, resolved_at, UNIQUE(file_path, file_sha256))`
5. `dismissed_download_rules (id PK, pattern_type, pattern_value, project_id, created_at, UNIQUE(pattern_type, pattern_value, project_id))`
6. `dictation_history (id PK, mode_id, stt_provider, stt_model, post_provider, post_model, active_app_bundle_id, output_mode, raw_text, processed_text, word_count, duration_ms, error, created_at)`
7. `deferred_talkbacks (id PK, source, title, spoken_text, created_at, played_at)`
8. `provider_health (provider_id PK, state CHECK('closed','open','half_open'), consecutive_failures, cooldown_until, last_error_kind, last_error_message, last_success_at, updated_at)`
9. `failover_events (id PK, from_provider, to_provider, reason_kind, reason_message, task_role, created_at)`
10. `run_locks (lock_key PK, owner_pid, acquired_at, expires_at)`
11. `runtime_flags (key PK, value, updated_at)`

Lease locks check `process.kill(owner_pid, 0)` to reclaim dead-PID locks, and startup recovers any `note_sync_state` left in `'processing'` without an active lock back to `'active'`.
