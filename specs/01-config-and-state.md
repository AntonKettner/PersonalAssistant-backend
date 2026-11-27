# 01 — Configuration, Security Guards & Local State

## 1. Local File Locations

Resolve paths via environment overrides first (for testability and XDG compliance), falling back to standard user directories:

- Config directory: `PA_CONFIG_DIR` -> `$XDG_CONFIG_HOME/personal-assistant` -> `~/.config/personal-assistant` (`0700`)
  - `config.yaml` (`0600`)
  - `routes.yaml` (`0600`)
- State directory: `PA_STATE_DIR` -> `$XDG_STATE_HOME/personal-assistant` -> `~/.local/state/personal-assistant` (`0700`)
  - `state.db` (`0600`, `bun:sqlite` WAL mode)
  - `inbox/` — staged transcripts awaiting interactive triage
  - `backups/<run_id>/` — pre-edit copies of task/timeline files
  - `notify-queue/` — atomic JSON trigger files read by Hammerspoon
  - `logs/` — structured JSONL logs

All path values inside `config.yaml` and `routes.yaml` support leading `~/` expansion to `os.homedir()`.

---

## 2. `config.yaml` Zod Schema

Validated strictly at startup (`z.strictObject` / explicit typed fields, zero `any`):

```ts
export const ConfigSchema = z.object({
  version: z.literal(1),
  allowed_roots: z.array(z.string().min(1)).min(1),
  privat_root: z.string().min(1),
  projects_root: z.string().min(1),
  self_label: z.string().min(1).default("Me"),
  openwhispr: z.object({
    db_path: z.string().min(1),
    meetings_folder: z.string().min(1).default("Meetings"),
    quiet_window_sec: z.number().int().min(10).default(60),
    min_words: z.number().int().min(1).default(50),
    poll_interval_sec: z.number().int().min(2).default(10),
    sidecar_pids_dir: z.string().min(1),
    max_attempts: z.number().int().min(1).max(10).default(3),
  }),
  downloads: z.object({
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
  claude: z.object({
    auth_mode: z.enum(["subscription", "api"]).default("subscription"),
    classifier_model: z.string().min(1).default("sonnet"),
    synthesis_model: z.string().min(1).default("opus"),
    cli_path: z.string().min(1).default("claude"),
    timeout_sec: z.number().int().min(30).default(300),
    api_key_env: z.string().min(1).optional(),
  }),
  t3_webhook: z.object({
    enabled: z.boolean().default(false),
    url: z.string().url(),
    secret_env: z.string().min(1).default("PA_T3_WEBHOOK_SECRET"),
    timeout_sec: z.number().int().min(1).default(15),
  }).optional(),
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
      api_key_env: z.string().min(1).default("ELEVENLABS_API_KEY"),
      voice_id: z.string().min(1),
      model_id: z.string().min(1).default("eleven_multilingual_v2"),
    }).optional(),
    local_cmd: z.object({
      command: z.array(z.string().min(1)).min(1),
    }).optional(),
  }),
  voice: z.object({
    spokenly_cli: z.string().min(1).default("spokenly"),
    computer_use_prefixes: z.array(z.string().min(1)).default(["computer", "screen", "desktop", "bildschirm"]),
    computer_use_launcher: z.enum(["tmux", "terminal", "ghostty"]).default("terminal"),
    tmux_session: z.string().min(1).default("pa-computer-use"),
  }),
});
```

Cross-field invariants enforced on load:
- Both `privat_root` and `projects_root` must pass `resolveSafePath(..., allowed_roots)`.
- When `t3_webhook?.enabled === true`, `t3_webhook.url` must use `https:` or target loopback (`127.0.0.1`, `localhost`, `::1`).
- When `talkback.provider === "elevenlabs"`, `talkback.elevenlabs` is required; when `"local_cmd"`, `talkback.local_cmd` is required.

---

## 3. `routes.yaml` Zod Schema & Atomic Updates

```ts
export const ProjectRouteSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-_]*$/),
  name: z.string().min(1),
  root_path: z.string().min(1),
  raw_transcripts_dir: z.string().min(1),
  notes_dir: z.string().min(1),
  todos_path: z.string().min(1),
  timeline_path: z.string().min(1),
  people: z.array(z.string()).default([]),
  keywords: z.array(z.string()).default([]),
  domains: z.array(z.string()).default([]),
  openwhispr_folders: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  download_subdirs: z.array(z.string()).default([]),
  default_download_dir: z.string().min(1).default("docs"),
  t3_project_hint: z.string().optional(),
  instructions: z.string().optional(),
  allow_tracked_raw: z.boolean().default(false),
});

export const RoutesFileSchema = z.object({
  version: z.literal(1),
  routes: z.array(ProjectRouteSchema),
});
```

Cross-field invariants enforced by `loadRoutes(path, config)`:
- `route.id` values must be globally unique.
- `route.root_path`, `raw_transcripts_dir`, `notes_dir`, `todos_path`, `timeline_path`, `default_download_dir`, and every entry in `download_subdirs` must resolve safely under `route.root_path` (or under `config.allowed_roots` for `root_path`), never escaping via `..` or symlinks.

### Atomic Write Protocol (`saveRoutes`)

Whenever triage adds or updates a route:
1. Acquire a short lease lock (`routes_yaml`) or file lock.
2. Validate the updated `RoutesFile` object with `RoutesFileSchema.parse()`.
3. Serialize to YAML and write to `<routes_path>.tmp.<pid>.<random>` with mode `0o600`.
4. Re-read and re-parse the temporary file to verify integrity.
5. Atomically swap via `fs.renameSync(tmpPath, routesPath)`.

---

## 4. Security & Safety Primitives (`src/core/safety.ts`)

1. **`resolveSafePath(candidatePath, allowedRoots)`**
   - Expands `~`, resolves relative to base if given.
   - Walks upward to the nearest existing ancestor, calls `fs.realpathSync` on both the ancestor and each root in `allowedRoots`, then re-joins the remaining non-existent suffix segments.
   - Verifies that the resolved canonical path equals a root or begins with `<realRoot>/`. Throws a typed `PathEscapeError` otherwise.
2. **`assertRawPathGitSafe(targetFilePath, repoRoot, allowTrackedRaw)`**
   - Checks if `targetFilePath` resides inside a git working tree (`git -C <dir> rev-parse --is-inside-work-tree`).
   - If not inside a git repo (e.g., standalone folder under `~/Privat`) or `allowTrackedRaw === true`, returns safe.
   - If inside a git repo, runs `git -C <gitRoot> check-ignore -q -- <targetFilePath>`. Exit `0` confirms the path is ignored (`.gitignore` or `.git/info/exclude`). Any other exit status throws `GitTrackingSafetyError`, forcing the pipeline to reject writing raw audio transcripts into tracked git history and stage to `inbox/` instead.
3. **`backupFiles(paths, backupDir)`**
   - Before invoking Opus for synthesis/task edits, copies each existing target file (`todos_path`, `timeline_path`, `notes_dir/<target>`) into `~/.local/state/personal-assistant/backups/<run_id>/` preserving relative paths.
4. **`buildClaudeEnv(config)`**
   - Copies `process.env`; when `config.claude.auth_mode === "subscription"`, explicitly runs `delete env.ANTHROPIC_API_KEY` so headless or interactive `claude` invocations use subscription auth rather than billing an API key.

---

## 5. SQLite State Schema (`state.db`)

Managed via `bun:sqlite` with `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;`.

```sql
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS note_sync_state (
  note_id INTEGER PRIMARY KEY,
  client_note_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','processing','done','needs_triage','failed')),
  transcript_sha256 TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  last_seen_change_at INTEGER NOT NULL,
  routed_project_id TEXT,
  raw_output_path TEXT,
  note_output_path TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER,
  last_error TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS triage_items (
  id TEXT PRIMARY KEY,
  note_id INTEGER NOT NULL,
  staged_path TEXT NOT NULL,
  summary TEXT NOT NULL,
  draft_todos_json TEXT NOT NULL,
  draft_timeline_json TEXT NOT NULL,
  candidates_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('pending','resolved','dismissed')),
  resolved_action TEXT,
  resolved_project_id TEXT,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE IF NOT EXISTS download_suggestions (
  id TEXT PRIMARY KEY,
  file_path TEXT NOT NULL,
  file_sha256 TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  where_from TEXT,
  suggested_project_id TEXT,
  suggested_dest_dir TEXT,
  suggested_filename TEXT,
  confidence REAL NOT NULL,
  reason TEXT,
  status TEXT NOT NULL CHECK(status IN ('preexisting','ignored','pending','copied','moved','denied','failed')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER,
  UNIQUE(file_path, file_sha256)
);

CREATE TABLE IF NOT EXISTS dismissed_download_rules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  pattern_type TEXT NOT NULL CHECK(pattern_type IN ('sha256','domain','filename_glob')),
  pattern_value TEXT NOT NULL,
  project_id TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(pattern_type, pattern_value, project_id)
);

CREATE TABLE IF NOT EXISTS deferred_talkbacks (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  title TEXT NOT NULL,
  spoken_text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  played_at INTEGER
);

CREATE TABLE IF NOT EXISTS run_locks (
  lock_key TEXT PRIMARY KEY,
  owner_pid INTEGER NOT NULL,
  acquired_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS runtime_flags (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

### Lease Locks & Crash Recovery

- `acquireLock(key, ttlMs)`: atomically deletes expired locks (`expires_at <= now`) or locks whose `owner_pid` is no longer alive (`process.kill(owner_pid, 0)` fails with `ESRCH`), then attempts `INSERT INTO run_locks`.
- On startup, any `note_sync_state` row stuck in `'processing'` without an active `note:<id>` lock is reset cleanly to `'active'` so a prior crash never orphans a finalized recording.
