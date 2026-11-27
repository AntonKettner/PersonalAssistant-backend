# 01 — Configuration, Transport, Failover & SQLite State

## 1. Runtime Paths & Single-Writer Ownership

- **Config dir (`PA_CONFIG_DIR` -> `$XDG_CONFIG_HOME/personal-assistant` -> `~/.config/personal-assistant`, mode `0700`):**
  - `config.yaml` (`0600`) — defaults to `{ version: 1 }` if absent so fresh installs boot cleanly.
  - `routes.yaml` (`0600`) — auto-seeds `personal` route (`~/Privat/Personal`) if absent.
  - `secrets.enc` (packaged prod) or `secrets.dev.enc` (dev mode) — encrypted JSON via Electron `safeStorage`.
- **State dir (`PA_STATE_DIR` -> `$XDG_STATE_HOME/personal-assistant` -> `~/.local/state/personal-assistant`, mode `0700`):**
  - `pa.sock` (`0600`) — Unix domain socket owned by the single `pa-backend` process.
  - `backend.pid` (`0600`) — JSON `{ pid, socket, started_at }`.
  - `state.db` (`0600`, `bun:sqlite` WAL), `inbox/`, `backups/<run_id>/`, `logs/`.

`pa-backend` is the **only writer** to `state.db`, `config.yaml`, and `routes.yaml`. `pa` CLI commands act as thin clients over `pa.sock` (starting `pa-backend` in standalone CLI tests only when `PA_TEST_MODE=1`). When spawned by Electron, `pa-backend` verifies single-instance via `backend.pid` (`process.kill(pid, 0)` + socket probe), resolves the user's login shell `PATH` once (`$SHELL -ilc 'printf %s "$PATH"'`), prints `{"socket":"<path>","pid":<pid>}` as its first stdout line, and exits cleanly on stdin EOF.

---

## 2. Canonical Zod Schemas (`packages/shared/src/schemas.ts`)

Zero `any`. Both `ConfigSchema` and `ProjectRouteSchema` supply complete defaults (via schema defaults/normalization before `.parse()`) so minimal `{ version: 1 }` config and `{ id, root_path }` route objects validate cleanly into full runtime configs.

### `ConfigSchema`

```ts
export const DictationModeSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
  name: z.string().min(1),
  prompt: z.string().default(""),
  output: z.enum([
    "paste_at_cursor",
    "paste_and_send",
    "copy_clipboard",
    "voice_dispatch",
  ]).default("paste_at_cursor"),
  stt_model: z.string().min(1).optional(),
  smart_spacing: z.boolean().optional(),
  smart_capitalization: z.boolean().optional(),
  apps: z.array(z.string()).default([]),
});

export const ProviderIdSchema = z.enum(["google", "anthropic", "codex"]);

export const ProviderDefSchema = z.object({
  kind: z.enum(["agy_cli", "claude_cli", "codex_cli", "mock"]),
  model: z.string().min(1),
  cli_path: z.string().min(1).default(""),
  timeout_sec: z.number().int().min(10).max(900).default(240),
  enabled: z.boolean().default(true),
});

export const ConfigSchema = z.object({
  version: z.literal(1),
  roots: z.object({
    privat: z.string().min(1).default("~/Privat"),
    projects: z.string().min(1).default("~/Projects"),
    extra: z.array(z.string().min(1)).default([]),
  }).default({ privat: "~/Privat", projects: "~/Projects", extra: [] }),
  self_label: z.string().min(1).default("Me"),
  app: z.object({
    open_at_login: z.boolean().default(true),
    show_in_dock: z.boolean().default(false),
    sound_cues: z.boolean().default(true),
  }).default({ open_at_login: true, show_in_dock: false, sound_cues: true }),
  dictation: z.object({
    region: z.enum(["us", "eu", "jp", "in"]).default("us"),
    model: z.string().min(1).default("stt-rt-v6"),
    languages: z.array(z.string().min(2)).min(1).default(["en", "de"]),
    custom_terms: z.array(z.string().min(1)).default([]),
    default_mode_id: z.string().min(1).default("verbatim"),
    hotkey: z.string().min(1).default("CommandOrControl+Shift+Space"),
    mic_device_id: z.string().min(1).default("default"),
    smart_spacing: z.boolean().default(true),
    smart_capitalization: z.boolean().default(true),
    cleanup_deadline_ms: z.number().int().min(500).max(15000).default(2500),
    paste_restore_delay_ms: z.number().int().min(100).max(2000).default(300),
    paste_enter_delay_ms: z.number().int().min(30).max(1000).default(100),
    word_replacements: z.array(z.object({
      from: z.string().min(1),
      to: z.string(),
      case_sensitive: z.boolean().default(false),
    })).default([]),
    modes: z.array(DictationModeSchema).min(1).default([
      { id: "verbatim", name: "Verbatim", prompt: "", output: "paste_at_cursor", apps: [] },
      { id: "clean-prose", name: "Clean Prose", prompt: "Remove filler words and fix punctuation while preserving meaning and tone.", output: "paste_at_cursor", apps: [] },
      { id: "assistant-command", name: "Assistant Command", prompt: "", output: "voice_dispatch", apps: [] },
    ]),
  }).default({}),
  providers: z.object({
    cooldown_sec: z.number().int().min(5).default(60),
    quota_cooldown_sec: z.number().int().min(30).default(900),
    roles: z.object({
      default: z.array(ProviderIdSchema).min(1).default(["google", "anthropic", "codex"]),
      private_content: z.array(ProviderIdSchema).min(1).default(["anthropic", "codex"]),
    }).default({ default: ["google", "anthropic", "codex"], private_content: ["anthropic", "codex"] }),
    definitions: z.record(ProviderIdSchema, ProviderDefSchema).default({
      google: { kind: "agy_cli", model: "gemini-4-hydrogen-medium", cli_path: "agy", timeout_sec: 120, enabled: true },
      anthropic: { kind: "claude_cli", model: "claude-opus-5-5", cli_path: "claude", timeout_sec: 240, enabled: true },
      codex: { kind: "codex_cli", model: "gpt-6.2-sol", cli_path: "codex", timeout_sec: 240, enabled: true },
    }),
  }).default({}),
  openwhispr: z.object({
    enabled: z.boolean().default(false),
    db_path: z.string().min(1).default("~/Library/Application Support/open-whispr/transcriptions.db"),
    folder_id: z.number().int().positive().nullable().default(null),
    space_id: z.number().int().positive().nullable().default(null),
    account_id: z.string().nullable().default(null),
    meetings_folder: z.string().min(1).default("Meetings"),
    quiet_window_sec: z.number().int().min(10).default(60),
    min_words: z.number().int().min(1).default(50),
    poll_interval_sec: z.number().int().min(2).default(10),
    max_attempts: z.number().int().min(1).max(10).default(3),
  }).default({}),
  downloads: z.object({
    enabled: z.boolean().default(false),
    dir: z.string().min(1).default("~/Downloads"),
    settle_sec: z.number().int().min(1).default(2),
    reconcile_interval_sec: z.number().int().min(5).default(30),
    ignore_extensions: z.array(z.string()).default([
      ".crdownload", ".part", ".download", ".tmp", ".opdownload",
      ".dmg", ".pkg", ".app", ".iso",
    ]),
    min_confidence: z.number().min(0).max(1).default(0.75),
    max_preview_chars: z.number().int().min(200).max(10000).default(2000),
  }).default({}),
  router: z.object({
    min_confidence: z.number().min(0).max(1).default(0.85),
  }).default({ min_confidence: 0.85 }),
  talkback: z.object({
    mode: z.enum(["speak", "toast", "off"]).default("speak"),
    hook_mode: z.enum(["toast", "speak", "off"]).default("toast"),
    provider: z.enum(["macos_say", "elevenlabs"]).default("macos_say"),
    distill_max_sentences: z.number().int().min(1).max(6).default(3),
    mute_during_calls: z.boolean().default(true),
    macos_voice: z.string().min(1).optional(),
    elevenlabs: z.object({
      voice_id: z.string().min(1),
      model_id: z.string().min(1).default("eleven_multilingual_v2"),
    }).optional(),
  }).default({}),
  voice: z.object({
    hotkey: z.string().min(1).default("CommandOrControl+Shift+A"),
    computer_use_prefixes: z.array(z.string().min(1)).default(["computer", "screen", "desktop", "bildschirm"]),
  }).default({}),
});
```

Cross-field assertions on load:
- Unique `dictation.modes[].id` and `dictation.default_mode_id` exists in `modes`.
- Each role (`default`, `private_content`) references valid defined providers with at least one `enabled: true` entry.
- `talkback.provider === "elevenlabs"` requires `talkback.elevenlabs`.

### `RoutesFileSchema` & Mutex-Guarded Atomic Updates

```ts
export const ProjectRouteSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
  name: z.string().min(1).optional(),
  root_path: z.string().min(1),
  raw_transcripts_dir: z.string().min(1).default(".meetings/raw"),
  notes_dir: z.string().min(1).default(".meetings"),
  todos_path: z.string().min(1).default(".todos/README.md"),
  timeline_path: z.string().min(1).default(".meetings/timeline.md"),
  people: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  domains: z.array(z.string()).default([]),
  openwhispr_folders: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  download_subdirs: z.array(z.string()).default([]),
  default_download_dir: z.string().min(1).default("docs"),
  t3_project_hint: z.string().optional(),
  instructions: z.string().optional(),
});

export const RoutesFileSchema = z.object({
  version: z.literal(1),
  routes: z.array(ProjectRouteSchema),
});
```

Invariants & concurrency control:
- Allowed roots = `[roots.privat, roots.projects, ...roots.extra]`. Every `route.root_path` must pass `resolveSafePath(..., allowedRoots)`; every relative sub-path (`raw_transcripts_dir`, `notes_dir`, `todos_path`, `timeline_path`, `default_download_dir`, `download_subdirs[]`) must pass `resolveSafePath(..., [route.root_path])`.
- Route IDs must be unique; `openwhispr_folders` cannot collide across routes or match `config.openwhispr.meetings_folder`.
- All route mutations acquire an in-process async mutex **across the full read -> check ETag -> modify -> Zod validate -> temp write (`0600`) -> re-parse -> `renameSync` cycle**. `PUT /api/routes` requires `If-Match: <sha256>` returning `409 Conflict` if stale. `fs.watch` reloads external edits cleanly.

---

## 3. Secrets Vault & Loopback Transport

### `SecretsSchema`
`{ soniox_api_key?: string, elevenlabs_api_key?: string, t3_webhook_url?: string, t3_webhook_secret?: string }`.
- Stored via Electron `safeStorage` in `secrets.enc` (or `secrets.dev.enc`). Guarded by `safeStorage.isEncryptionAvailable()`: if Keychain is temporarily locked at boot, Electron marks vault unavailable and surfaces a non-blocking Settings banner rather than hanging login boot.
- Synced from Electron Main to `pa-backend` over `pa.sock` (`POST /internal/secrets/sync`). Renderer only sees `{ soniox: boolean, elevenlabs: boolean, t3_webhook: boolean }` (never raw values). CLI/test env fallback (`SONIOX_API_KEY`, `ELEVENLABS_API_KEY`, `PA_T3_WEBHOOK_URL`, `PA_T3_WEBHOOK_SECRET`) applies only when `PA_TEST_MODE=1`.

### Transport & API Surface

Primary transport is `Bun.serve({ unix: sockPath })` inside `0700` state dir (`0600` socket). If socket binding fails on an exotic filesystem, fallback binds `127.0.0.1:0` with a per-session 256-bit bearer token held solely by Electron Main + strict `Host: 127.0.0.1:<port>` check. Renderer **never** connects to `pa.sock` directly — it calls typed Electron Preload IPC (`window.pa`) and streams 16kHz PCM frames over a bounded `MessagePort`.

**Canonical REST & Stream Endpoints:**
- `GET /api/health` -> `{ ok, version, pid, uptime_ms, onboarding_completed }`
- `GET/PUT /api/config` (`{ config, permissions_hint, login_item_status }`)
- `GET/PUT /api/routes` (`{ routes, etag, path_status }` — `PUT` checks `If-Match`)
- `GET /api/secrets/status`, `POST /internal/secrets/sync` (Main-only)
- `POST /api/dictation/sessions` (`{ modeId? }`), `POST /api/dictation/sessions/:id/audio` (chunked PCM stream), `POST /api/dictation/sessions/:id/stop`, `POST /api/dictation/sessions/:id/cancel`, `POST /api/dictation/test-text`
- `GET /api/history` (dictation history + processed meetings + OpenWhispr historical list), `GET /api/inbox` (pending triage + download suggestions + deferred talkbacks)
- `POST /api/meetings/sync` (`{ dryRun?, noteId? }`), `POST /api/meetings/:noteId/retry`, `POST /api/triage/:id/apply`
- `POST /api/downloads/scan`, `POST /api/downloads/:id/resolve` (`{ action: "copy" | "move" | "deny" }`)
- `POST /api/voice/dispatch` (`{ text }`), `POST /api/talkback/speak`, `POST /api/talkback/:id/play`, `POST /api/talkback/hook`
- `GET /api/providers`, `POST /api/providers/:id/reset`
- `GET /api/system/permissions`, `POST /api/system/open-settings`, `POST /api/system/install-cli`
- `GET /api/doctor` (`?live=1` for opt-in Soniox/CLI probe), `GET /api/logs/export` (sanitized), `GET /api/events` (SSE discriminated union: `dictation.state`, `dictation.tokens`, `dictation.completed`, `inbox.updated`, `provider.health`, `voice.hud_alert`)

Uniform error envelope: `{ error: { code: "VALIDATION_ERROR" | "NOT_FOUND" | "CONFLICT" | "INTERNAL_ERROR", message, details? } }`. Request logs log `url.pathname` + status + duration only.

---

## 4. Provider Contract, CLI Adapter Table & Cooldown Failover

`export type TaskKind = "dictation_cleanup" | "classification" | "synthesis" | "speech_distill";`

All LLM operations are pure **text-in, JSON-out** via `complete<T>(role: "default" | "private_content", task: TaskKind, prompt: string, schema: z.ZodType<T>, deadlineMs: number): Promise<{ data: T, providerId: ProviderId, model: string }>`. No LLM receives write tools, repo cwd, or user hooks.

| Kind | Exact CLI Invocation (prompt piped via `stdin`, empty temp `cwd`) | Output Parsing | Auth / Env Isolation (`buildProviderEnv`) |
| --- | --- | --- | --- |
| `agy_cli` | `agy -p --model <model> --output-format json --json-schema <tmpSchemaPath> --mode plan --sandbox --disable-slash-commands --print-timeout <sec>` | Parse JSON stdout (`response`/`result`), then Zod-parse | Strip `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_GENAI_USE_VERTEXAI` + all vault secrets + set `PA_TALKBACK_SUPPRESS=1` |
| `claude_cli` | `claude -p --model <model> --tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}' --output-format json --json-schema <schemaJson> --disable-slash-commands --no-session-persistence` *(never `--bare`)* | Parse JSON envelope `.structured_output` or `.result`, then Zod-parse | Strip `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX` + all vault secrets + set `PA_TALKBACK_SUPPRESS=1` |
| `codex_cli` | `codex exec -m <model> -s read-only --ephemeral --skip-git-repo-check --output-schema <tmpSchemaPath> -o <tmpOutPath> -` | Read `<tmpOutPath>` (fallback JSON stdout), then Zod-parse | Strip `OPENAI_API_KEY` + all vault secrets + set `PA_TALKBACK_SUPPRESS=1` |
| `mock` | In-process test stub | Returns mock JSON | Test mode only |

### Cooldown Failover Rules
- Walks `config.providers.roles[role]` in order (`default`: `google -> anthropic -> codex`; `private_content`: `anthropic -> codex`).
- Skips disabled entries and entries where `provider_health.cooldown_until > now`.
- Enforces total `deadlineMs` across the chain (remaining time passed to each subsequent provider).
- **Error Classification (strictly on non-zero exit code, stderr, or structured error fields — never matching prose output!):**
  - `quota_exhausted` (`429`, `RESOURCE_EXHAUSTED`, `quota`, `rate_limit`, `insufficient_quota`, `usage limit`) -> set `cooldown_until = now + quota_cooldown_sec`.
  - `transient` (timeout, `5xx`, network reset) -> set `cooldown_until = now + cooldown_sec`.
  - Immediately fail over to the next provider (so Google quota exhaustion fails over immediately to **Anthropic `claude-opus-5-5` first**), update `provider_health`, and emit SSE `provider.health` (tray/Settings status updates; no intrusive toast).

---

## 5. Hardened Security Primitives (`packages/backend/src/core/safety.ts`)

1. **`resolveSafePath(candidate, allowedRoots)`:** Expands `~`, normalizes macOS NFC, walks existing segments checking `lstatSync` to reject escaping or dangling symlinks, canonicalizes via `realpathSync`, verifies containment via `path.relative` (using APFS case-folded comparison on macOS), and writes files via temp-file + `O_NOFOLLOW` check.
2. **`assertRawPathGitSafe(targetFilePath, routeRoot)`:** Verifies `git -C <routeRoot> rev-parse --is-inside-work-tree`. If not a git repo, returns safe. Inside a git repo: requires `git -C <routeRoot> ls-files --error-unmatch -- <rel>` to exit non-zero (not already tracked) **AND** `git -C <routeRoot> check-ignore -q -- <rel>` to exit `0` (works even before target directory exists!). Any other git error aborts safely to `inbox/`.
3. **`backupFiles(paths, backupDir)`:** Copies target files prior to mutation; prunes backups older than 30 days on startup.

---

## 6. SQLite State Schema (`packages/backend/src/state/db.ts`)

Single-writer `bun:sqlite` (`PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;`):

1. `schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)`
2. `note_sync_state (note_id INTEGER PRIMARY KEY, space_id INTEGER, account_id TEXT, status TEXT NOT NULL CHECK(status IN ('preexisting','active','processing','done','needs_triage','failed')), transcript_sha256 TEXT NOT NULL, applied_sha256 TEXT, last_seen_change_at INTEGER NOT NULL, routed_project_id TEXT, raw_output_path TEXT, note_output_path TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_retry_at INTEGER, last_error TEXT, updated_at INTEGER NOT NULL)`
3. `triage_items (id TEXT PRIMARY KEY, note_id INTEGER NOT NULL, staged_path TEXT NOT NULL, summary TEXT NOT NULL, suggested_new_folder_slug TEXT NOT NULL, candidates_json TEXT NOT NULL, reason TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','resolved','dismissed')), resolved_action TEXT, resolved_project_id TEXT, created_at INTEGER NOT NULL, resolved_at INTEGER)` + partial unique index `CREATE UNIQUE INDEX IF NOT EXISTS idx_triage_pending_note ON triage_items(note_id) WHERE status = 'pending'`
4. `download_suggestions (id TEXT PRIMARY KEY, file_path TEXT NOT NULL, file_sha256 TEXT, file_size INTEGER NOT NULL, file_mtime_ms INTEGER NOT NULL, where_from TEXT, suggested_project_id TEXT, suggested_dest_dir TEXT, suggested_filename TEXT, resolved_path TEXT, confidence REAL NOT NULL, reason TEXT, status TEXT NOT NULL CHECK(status IN ('preexisting','ignored','pending','copied','moved','denied','failed')), created_at INTEGER NOT NULL, resolved_at INTEGER, UNIQUE(file_path, file_size, file_mtime_ms))` + index on `(file_sha256, status)`
5. `dictation_history (id TEXT PRIMARY KEY, mode_id TEXT NOT NULL, stt_model TEXT NOT NULL, post_provider TEXT, active_app_bundle_id TEXT, output_mode TEXT NOT NULL, raw_text TEXT NOT NULL, processed_text TEXT NOT NULL, word_count INTEGER NOT NULL, duration_ms INTEGER NOT NULL, partial INTEGER NOT NULL DEFAULT 0, error TEXT, created_at INTEGER NOT NULL)`
6. `deferred_talkbacks (id TEXT PRIMARY KEY, source TEXT NOT NULL, title TEXT NOT NULL, spoken_text TEXT NOT NULL, created_at INTEGER NOT NULL, played_at INTEGER)`
7. `provider_health (provider_id TEXT PRIMARY KEY, cooldown_until INTEGER, consecutive_failures INTEGER NOT NULL DEFAULT 0, last_error_kind TEXT, last_error_message TEXT, last_success_at INTEGER, updated_at INTEGER NOT NULL)`
8. `kv_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)`
