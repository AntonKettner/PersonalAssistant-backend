# 03 — OpenWhispr Ingest, Shared Router & JSON-Out Opus Synthesis

## 1. Per-Poll Read-Only OpenWhispr Contract (`packages/backend/src/ingest/openwhispr/db.ts`)

Targets OpenWhispr `1.11.0` (`~/Library/Application Support/open-whispr/transcriptions.db`).

- **Open & Close Per Poll:** Never hold a persistent reader handle across intervals (prevents blocking OpenWhispr WAL checkpoints). Each poll opens `new Database(dbPath, { readonly: true })`, sets `PRAGMA busy_timeout = 3000`, reads inside a short transaction, and closes immediately. If SQLite returns a busy/open error on poll, log and skip that poll cleanly without copying WAL files.
- **Startup Schema Check:** `PRAGMA table_info` verifies `folders` (`id, name, space_id, account_id, deleted_at`), `notes` (`id, title, content, enhanced_content, transcript, note_type, folder_id, space_id, account_id, created_at, updated_at, deleted_at`), and `speaker_mappings` (`note_id, speaker_id, display_name`).
- **Consistent Account & Folder Scope:**
  - Target folders = configured `folder_id` (or `folders.name = openwhispr.meetings_folder`) **UNION** all `route.openwhispr_folders`, filtering `folders.deleted_at IS NULL` and optional `space_id` / `account_id`. If ambiguous across multiple active accounts with no explicit `account_id`, warn in UI/doctor until pinned.
  - Apply the identical `(space_id, account_id, folder_id)` scope to **every** OpenWhispr read path (polling, manual `POST /api/meetings/sync`, retry, and triage). Fetch all `note_type` values where `deleted_at IS NULL`.

---

## 2. Seeding & Stop-Detection State Machine (`watcher.ts`)

In-memory `Set<number>` tracks active synthesis runs (`note_sync_state` persists resting states only). On startup, any prior `active` note resumes normally.

1. **First-Run Seeding:** Controlled strictly by `kv_state('openwhispr_seeded')` (never inferred from empty `note_sync_state`). When `'openwhispr_seeded'` is unset, insert all current matched notes as `status = 'preexisting'` (`attempts = 0`), then set `openwhispr_seeded = '1'`. Historical notes stay browsable in History for manual import via `POST /api/meetings/sync { noteId }`.
2. **Stop Detection (Keyed on `transcript_sha256`):**
   - `done` notes never auto-re-run when `content` or `enhanced_content` changes (manual Re-sync uses `forceResync: true`).
   - If unseen or `transcript_sha256` changed while not currently claimed in memory: upsert `status = 'active'`, `last_seen_change_at = now`, **reset `attempts = 0`**, and update `title` / `note_created_at`.
   - Eligible when: `wordCount >= min_words`, `now - last_seen_change_at >= quiet_window_sec * 1000`, `macos-helper mic-in-use === false`, and `next_retry_at <= now`.
3. **Cooldown & Retry Cap:**
   - If `untrusted_content` (`anthropic`) is unavailable/cooling down, keep `status = 'active'`, set `next_retry_at = cooldown_until`, and **do not increment `attempts`**.
   - On synthesis/router failure, increment `attempts` with exponential backoff (`60s`, `300s`, `900s`); at `attempts >= max_attempts` (`3`), transition to `status = 'failed'` and emit `inbox.updated`.

---

## 3. Transcript Rendering (`render.ts`)

- Parse `transcript` JSON (`[{ text, source, timestamp, speaker }]`), degrading gracefully to plain text on malformed input.
- Map `source === "mic"` -> `config.self_label`; otherwise `speaker_mappings.get(speaker)` -> `Speaker 1`, `Speaker 2`, etc.
- Coalesce consecutive chunks by the same speaker within `5.0s`, format `[MM:SS]` (or `[HH:MM:SS]`), and prepend YAML frontmatter (`openwhispr_id`, `created_at`, `routed_project`, `participants`).

---

## 4. Unified Document Router (`packages/backend/src/core/router.ts`)

Shared by OpenWhispr ingestion and Downloads triage:

1. **Tier 1 (Deterministic, `confidence = 1.0`):** Matches ONLY (a) `route.openwhispr_folders`, (b) explicit tag `[tag]` or `(?<![#\w])#([A-Za-z0-9][A-Za-z0-9-_]*)` in `title` or first 3 lines of `content` (excluding Markdown headings), or (c) unique `route.domains` match (`WhereFroms` URLs). Multi-route ties fall through to Tier 2.
2. **Tier 2 (`complete("untrusted_content", "classification", ..., deadlineMs)`):**
   - Note `route.people` and `route.keywords` are supplied strictly as **Tier-2 prompt hints** (never Tier-1 auto-matches, avoiding false `1.0` matches on words like `"release"`).
   - Enforces `project_id` dynamically against `z.enum(routeIds).nullable()` (`MeetingClassificationSchema`).
   - Uses bounded `<untrusted_transcript>` slices (start 1,500 / mid 1,000 / end 1,500 chars).
3. **Tier 3 (Gate):** If `project_id === null` or `confidence < config.router.min_confidence` (`0.85`), stage rendered note to `stateDir/inbox/`, upsert `triage_items` (`status = 'pending'`, updating existing pending item if `note_id` re-triggers with a new hash), set `note_sync_state.status = 'needs_triage'`, and emit `inbox.updated`.

---

## 5. Global Serialized JSON-Out Opus Synthesis (`executor.ts`)

All synthesis runs execute through a single global FIFO async queue inside `pa-backend` (preventing concurrent edits to the same repo):

1. **Raw Archive:** Resolve `raw_output_path` and `note_output_path` via `resolveSafePath(..., [route.root_path])` (reusing stored paths on re-sync, else `YYYY-MM-DD-<slug>-n<note_id>.md`). Verify `assertRawPathGitSafe(raw_output_path)`. If unsafe/tracked, transition to `needs_triage`. Write raw transcript atomically.
2. **Tool-Free JSON-Out Call (`SynthesisOutputSchema`):** Call `complete("untrusted_content", "synthesis", prompt, SynthesisOutputSchema, 120_000)` with `<untrusted_transcript>` wrapper, `route.instructions`, and existing `todos_path`/`timeline_path` snippets. `todo_ops` supports **`add` and `complete` only**.
3. **Pre-Publish Verification & Idempotent Apply (Bun Only):**
   - Re-check current OpenWhispr `transcript_sha256` before mutating repo files: if the recording resumed mid-LLM call, abort without writing files and return `status = 'active'`.
   - Back up existing target note, `todos_path`, and `timeline_path` into `backups/<run_id>/`.
   - Strip any `<!--` / `-->` sequences and leading `#` headings from LLM text fields so model output cannot corrupt markers or inject document sections.
   - Inside `todos_path` and `timeline_path`, replace (or insert) the bounded block `<!-- pa:note:<note_id> --> ... <!-- /pa:note:<note_id> -->` with generated `add` tasks / timeline items.
   - For `complete` ops: scan existing `- [ ]` lines outside marker blocks; flip to `- [x]` **only** on an exact, unique trimmed-text match, otherwise leave untouched and log `"unapplied"` in the audit table.
   - Build `## Task & Timeline Updates Applied` programmatically from the actual applied edits and write `note_output_path` atomically.

---

## 6. Simplified Triage (`packages/backend/src/core/triage.ts`)

`POST /api/triage/:id/apply` (`TriageApplySchema`) and `pa triage apply`:
1. **`attach` (`project_id`):** If `assertRawPathGitSafe` fails only because `raw_transcripts_dir` lacks an ignore rule inside a git worktree (and file is not tracked), append `<raw_transcripts_dir>/` to `.git/info/exclude` (never modifying tracked `.gitignore`), run synthesis, mark triage `resolved`, and delete `staged_path`.
2. **`new_project` (`name`, `parent: "privat" | "projects"`, `git_init`):** NFC-normalize and sanitize `name` (no `/`, no leading `.`, `<= 64` chars), resolve safely under selected root, scaffold `.meetings/`, `.meetings/raw/`, `.todos/README.md`, `.meetings/timeline.md`, `README.md`, and `.gitignore` (plus `git init -b main` if `git_init`), register route atomically in `routes.yaml`, run synthesis, and delete `staged_path`.
3. **`dismiss`:** Mark `triage_items.status = 'dismissed'`, transition `note_sync_state.status = 'preexisting'`, and delete `staged_path`.
