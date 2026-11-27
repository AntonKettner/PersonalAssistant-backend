# 03 — OpenWhispr Ingest, Shared Router & JSON-Out Opus Synthesis

## 1. Per-Poll Read-Only OpenWhispr Contract (`packages/backend/src/ingest/openwhispr/db.ts`)

Targets OpenWhispr `1.11.0` (`~/Library/Application Support/open-whispr/transcriptions.db`).

- **Open & Close Per Poll:** Never hold a persistent reader handle across intervals. Each poll opens `new Database(dbPath, { readonly: true })`, sets `PRAGMA busy_timeout = 3000`, reads inside a short transaction, and closes immediately. On busy/open error, log and skip cleanly without copying WAL files.
- **Startup Schema Check:** `PRAGMA table_info` verifies `folders` (`id, name, space_id, account_id, deleted_at`), `notes` (`id, title, content, enhanced_content, transcript, note_type, folder_id, space_id, account_id, created_at, updated_at, deleted_at`), and `speaker_mappings` (`note_id, speaker_id, display_name`).
- **Consistent Account & Folder Scope:**
  - Target folders = configured `folder_id` (or `folders.name = openwhispr.meetings_folder`) **UNION** all `route.openwhispr_folders`, filtering `folders.deleted_at IS NULL` and optional `space_id` / `account_id`. Warn in UI/doctor if ambiguous across accounts.
  - Apply the identical `(space_id, account_id, folder_id)` scope to every OpenWhispr read path, fetching all `note_type` values where `deleted_at IS NULL`.

---

## 2. Seeding & Stop-Detection State Machine (`watcher.ts`)

In-memory `Set<number>` tracks active synthesis runs (`note_sync_state` persists resting states only). On startup, any prior `active` note re-runs idempotently.

1. **Per-Folder First-Run Seeding:** Controlled per matched folder via `kv_state('openwhispr_seeded_folder:<folder_id>')`. When a folder key is unset, insert all current matched notes in that folder as `status = 'preexisting'` (`attempts = 0`), then set the folder key `'1'`. Historical notes stay browsable in History for manual import via `POST /api/meetings/sync { noteId }`.
2. **Stop Detection (Keyed on `transcript_sha256`):**
   - `done` notes never auto-re-run when `content` or `enhanced_content` changes (manual Re-sync uses `forceResync: true`).
   - If unseen or `transcript_sha256` changed while unclaimed: upsert `status = 'active'`, `last_seen_change_at = now`, **reset `attempts = 0`**, and update `title` / `note_created_at` (preserving any user-pinned `routed_project_id` unless overridden).
   - Eligible when: `wordCount >= min_words`, `now - last_seen_change_at >= quiet_window_sec * 1000`, `activeBundleIds` from `macos-helper mic-in-use` does not include `"com.gizmolabs.openwhispr"`, and `next_retry_at <= now`.
3. **Cooldown & Retry Cap:**
   - If tool-free synthesis (`getUntrustedProviders`) is cooling down, keep `status = 'active'`, set `next_retry_at = cooldown_until`, and **do not increment `attempts`**.
   - On failure, increment `attempts` with exponential backoff (`60s`, `300s`, `900s`); at `attempts >= max_attempts` (`3`), transition to `status = 'failed'` and emit `inbox.updated`.

---

## 3. Transcript Rendering (`render.ts`)

- Parse `transcript` JSON (`[{ text, source, timestamp, speaker }]`), degrading cleanly to plain text on malformed input.
- Map `source === "mic"` -> `config.self_label`; else `speaker_mappings.get(speaker)` -> `Speaker 1`, `Speaker 2`, etc.
- Coalesce consecutive chunks by same speaker within `5.0s`, format `[MM:SS]` (or `[HH:MM:SS]`), and prepend YAML frontmatter (`openwhispr_id`, `created_at`, `routed_project`, `participants`).

---

## 4. Unified Document Router (`packages/backend/src/core/router.ts`)

Shared by OpenWhispr ingestion and Downloads triage:

1. **Tier 1 (Deterministic, `confidence = 1.0`):** Matches ONLY (a) `route.openwhispr_folders`, (b) explicit tag `[tag]` or `(?<![#\w])#([A-Za-z0-9][A-Za-z0-9_-]*)` in `title` or first 3 lines of `content` (excluding Markdown headings), or (c) unique `route.domains` match (`WhereFroms` URLs). Multi-route ties fall through to Tier 2.
2. **Tier 2 (`complete("classification", ..., deadlineMs)` via `TOOL_FREE_PROVIDERS`):**
   - `route.people` and `route.keywords` are supplied strictly as **Tier-2 prompt hints** (never Tier-1 auto-matches).
   - Validates `project_id` dynamically against `z.enum(routeIds).nullable()` (`MeetingClassificationSchema`).
   - Uses bounded `<untrusted_transcript>` slices (start 1,500 / mid 1,000 / end 1,500 chars).
3. **Tier 3 (Gate):** If `project_id === null` or `confidence < config.router.min_confidence` (`0.85`), stage rendered note to `stateDir/inbox/`, upsert `triage_items` (`status = 'pending'`), set `note_sync_state.status = 'needs_triage'`, and emit `inbox.updated`. Any subsequent clean route clears stale `pending` triage rows and removes `staged_path`.

---

## 5. Global Serialized JSON-Out Opus Synthesis (`executor.ts`)

All synthesis runs execute through a single global FIFO async queue inside `pa-backend`:

1. **Raw Archive & Auto-Exclude:** Resolve `raw_output_path` and `note_output_path` via `resolveSafePath(..., [route.root_path])`. If `assertRawPathGitSafe` finds an untracked file not yet ignored inside a git repo, automatically append the `<gitRoot>`-relative POSIX path of `raw_transcripts_dir` with trailing `/` to `git rev-parse --path-format=absolute --git-path info/exclude` and re-verify. Only if `raw_output_path` is **already tracked in git** (or git safety errors), stage rendered note to `stateDir/inbox/`, upsert `pending` `triage_items`, transition to `needs_triage`, and emit `inbox.updated`. Write raw transcript atomically once safe.
2. **Tool-Free JSON-Out Call (`SynthesisOutputSchema`):** Call `complete("synthesis", prompt, SynthesisOutputSchema, config.providers.definitions.anthropic.timeout_sec * 1000)` with `<untrusted_transcript>` wrapper, `route.instructions`, and existing `todos_path`/`timeline_path` snippets.
3. **Todo/Timeline Ownership & Idempotent Apply:**
   - **Pre-Write Check & Backups:** Re-check live OpenWhispr `transcript_sha256` (if changed mid-call, abort without file mutations and keep `'active'`). Back up existing note, `todos_path`, and `timeline_path` into `backups/<run_id>/`. Strip `<!--` / `-->` and leading `#` headings from LLM text fields.
   - **Todos Ownership Invariant (`todos_path`):** The user owns all checked (`- [x]`) or edited lines; PA owns only untouched open (`- [ ]`) lines carrying `<!-- pa:n<note_id> -->`. Re-sync replaces only this note's untouched open PA-tagged lines (never unchecking `[x]` lines or clobbering user reorganizations).
   - **`todo_completes`:** Scans all `- [ ]` and `- [x]` lines in `todos_path` (stripping trailing `<!-- pa:n<id> -->` before exact trimmed comparison): flips an exact unique open `- [ ]` match to `- [x]` (`"applied"`); if matching task text is exclusively `[x]`, logs `"already_done"`; otherwise leaves untouched and logs `"unapplied"` in the Markdown audit table.
   - **Timeline (`timeline_path`):** Replaces (or appends) the bounded marker block `<!-- pa:note:<note_id> --> ... <!-- /pa:note:<note_id> -->`.
   - Builds `## Task & Timeline Updates Applied` Markdown audit table from applied diffs and writes `note_output_path` atomically. Crashed applies stay `'active'` and re-run idempotently.

---

## 6. Simplified Triage (`packages/backend/src/core/triage.ts`)

`POST /api/triage/:id/apply` (`TriageApplySchema`) and `pa triage apply`:
1. **`attach` (`project_id`):** Persists `routed_project_id = project_id`, verifies `assertRawPathGitSafe` (rejecting with `409 CONFLICT` if `raw_output_path` is already tracked in git; auto-excluding untracked dirs via `info/exclude`), marks `triage_items.status = 'resolved'` (`resolved_action = 'attach'`, `resolved_project_id`), runs synthesis, and deletes `staged_path`.
2. **`new_project` (`name`, `parent: "privat" | "projects"`, `git_init`):** NFC-normalizes and slugifies `name` to `ProjectRouteSchema.id` (rejecting empty/reserved collisions, adding `-2` suffix if needed), resolves safely under selected root, scaffolds `.meetings/`, `.meetings/raw/`, `.todos/README.md`, `.meetings/timeline.md`, `README.md`, `.gitignore` (`git init -b main` if `git_init`), atomically updates `routes.yaml`, persists `routed_project_id`, marks `triage_items.status = 'resolved'`, runs synthesis, and deletes `staged_path`.
3. **`dismiss`:** Marks `triage_items.status = 'dismissed'`, transitions `note_sync_state.status = 'preexisting'`, and deletes `staged_path`.
