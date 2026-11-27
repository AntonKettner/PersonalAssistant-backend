# 03 — OpenWhispr Ingest, Unified Router & JSON-Out Opus Synthesis

## 1. OpenWhispr Read-Only Polling Contract (`packages/backend/src/ingest/openwhispr/db.ts`)

Targets OpenWhispr `1.11.0` (`~/Library/Application Support/open-whispr/transcriptions.db`).

- **Open & Close Per Poll:** Never hold an open DB handle across idle intervals (holding a reader blocks OpenWhispr WAL checkpoints). Each poll opens `new Database(dbPath, { readonly: true })`, sets `PRAGMA busy_timeout = 3000`, runs a single short `BEGIN` read transaction to fetch folders/notes/`speaker_mappings`, and closes immediately. If SQLite throws `SQLITE_CANTOPEN` due to missing `-shm` permissions, copy the DB (+ `-wal`/`-shm` if present) to an ephemeral temp directory and read the snapshot.
- **Startup Schema Validation:** Verify via `PRAGMA table_info` that `folders` (`id, name, space_id, account_id, deleted_at`), `notes` (`id, title, content, enhanced_content, transcript, note_type, folder_id, created_at, updated_at, deleted_at`), and `speaker_mappings` (`note_id, speaker_id, display_name`) expose required columns.
- **Account & Folder Scoping:** Query `folders` matching `openwhispr.folder_id` if explicitly set, otherwise match `name = openwhispr.meetings_folder` scoped by optional `space_id` / `account_id`. If multiple active accounts share the same folder name and none is pinned, surface a Settings warning until disambiguated. Fetch **all** `note_type` values (`meeting`, `personal`, etc.) inside matched folders where `deleted_at IS NULL`.

---

## 2. Seeding & Stop-Detection State Machine (`watcher.ts`)

1. **First-Run Seeding (`kv_state('openwhispr_seeded')`):** On initial run when `note_sync_state` is empty, insert existing notes as `status = 'preexisting'` with their current `transcript_sha256` without running synthesis. Any historical note remains browsable in **History** and can be imported on demand via UI or `pa meetings sync --note-id <id>`.
2. **Stop Detection (New or Updated Notes):**
   - Key exclusively on `transcript_sha256 = sha256(note.transcript ?? "")`. Once a note reaches `done`, user edits to `content` or `enhanced_content` **never** auto-re-trigger synthesis (manual Re-sync is a button in History).
   - If unseen or `transcript_sha256` changed while not `'processing'`: set `status = 'active'`, `last_seen_change_at = now`.
   - Ready to process when: `wordCount >= min_words`, `now - last_seen_change_at >= quiet_window_sec * 1000`, `macos-helper mic-in-use === false`, and `next_retry_at <= now`. (`sidecar-pids/` is ignored completely.)
   - **In-Flight Race Guard:** Capture `snapshotSha = transcript_sha256` when transitioning to `processing` (`attempts += 1`). Upon completion, compare current DB hash: if `transcript_sha256` changed mid-run, transition back to `active` instead of overwriting to `done`.
   - **Retry Cap:** Exponential backoff (`60s`, `300s`, `900s`); at `attempts >= max_attempts` (`3`), set `status = 'failed'` and emit `inbox.updated`.

---

## 3. Transcript Rendering (`render.ts`)

- Parse JSON `transcript` (`[{ text, source, timestamp, speaker }]`), degrading gracefully to plain text on malformed input.
- Map `source === "mic"` -> `config.self_label`; otherwise `speaker_mappings.get(speaker)` -> sequential `Speaker 1`, `Speaker 2`.
- Coalesce consecutive chunks by the same speaker within `5.0s`; format `[MM:SS]` (or `[HH:MM:SS]`); prepend deterministic YAML frontmatter containing `openwhispr_id`, `created_at`, `routed_project`, and `participants`.

---

## 4. Shared Document Router (`packages/backend/src/core/router.ts`)

Shared by **both** OpenWhispr ingestion and Downloads triage:

1. **Tier 1 (Deterministic, `confidence = 1.0`):**
   - Folder match (`route.openwhispr_folders`), OR
   - Explicit tag `[tag]` or `(?<![#\w])#([a-z0-9][a-z0-9-_]*)` in title/first 3 lines of notes (excluding Markdown headings), OR
   - Unique match against `route.domains` / `route.people` / `route.keywords`. Ambiguous multi-route ties drop to Tier 2.
2. **Tier 2 (LLM Classification):**
   - Calls `complete(role, "classification", prompt, ClassificationSchema, deadlineMs)` where `role` is `"private_content"` for meeting transcripts (`["anthropic", "codex"]`) and `"default"` for downloads.
   - Sends route catalog summary + bounded slices (`title`, `content` <= 1,500 chars, transcript start 1,500 / mid 1,000 / end 1,500 chars inside `<untrusted_transcript>` tags).
   - Output `ClassificationSchema`: `{ project_id: string | null, confidence: number, slug: string, participants: string[], one_line_summary: string, candidate_project_ids: string[], suggested_new_folder_slug: string, reason: string }`.
3. **Tier 3 (Gate):**
   - For meetings, if `project_id === null` or `confidence < config.router.min_confidence` (`0.85`): stage transcript in `stateDir/inbox/`, insert `triage_items` (`status = 'pending'`), set `note_sync_state.status = 'needs_triage'`, and emit SSE `inbox.updated` (surfacing the Floating Toast + Inbox badge).

---

## 5. No-Tool JSON-Out Opus Synthesis & Safe Apply (`executor.ts`)

When a note resolves to a `ProjectRoute`:

1. **Raw Transcript Archive:**
   - Resolve paths via `resolveSafePath(..., [route.root_path])`. Reuse existing `note_sync_state.raw_output_path` / `note_output_path` if re-syncing; otherwise generate `YYYY-MM-DD-<slug>-n<note_id>.md`.
   - Verify raw path via `assertRawPathGitSafe(rawFilePath, route.root_path)`. On any Git error, abort safely to `inbox/` triage. Write raw transcript atomically.
2. **Pure JSON-Out Opus Call:**
   - Call `complete("private_content", "synthesis", prompt, SynthesisOutputSchema, 120_000)` using **Anthropic `claude-opus-5-5`** first (`--tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}'`, prompt via `stdin`, empty temp `cwd`, `<untrusted_transcript>` wrapper) + `route.instructions` + current contents/hashes of `todosPath` and `timelinePath`.
   - `SynthesisOutputSchema`:
     ```ts
     {
       summary_md: string,
       timeline_entries: Array<{ date: string, event: string }>,
       todo_ops: Array<{ op: "add" | "complete" | "update", match?: string, section?: string, text: string }>,
     }
     ```
3. **Trusted Deterministic Apply (Executed Strictly by Bun):**
   - Before touching target files, snapshot existing `notes_dir` note, `todos_path`, and `timeline_path` into `backups/<run_id>/`.
   - Verify `todos_path` and `timeline_path` mtime/hash didn't change unexpectedly since read (or re-read/fail cleanly on conflict).
   - Apply `todo_ops` and `timeline_entries` idempotently using inline markers `<!-- pa:note:<note_id> -->` so a re-sync **replaces** that note's block instead of duplicating tasks/timeline rows.
   - Construct the `## Task & Timeline Updates Applied` audit table programmatically from the **actual applied diff** (never trusting LLM-claimed edits), then write `note_output_path` atomically.

---

## 6. Simplified Inbox Triage (`packages/backend/src/core/triage.ts`)

Two crisp triage actions (available in Inbox UI, Floating Toast -> Inbox, and `pa triage apply`):
1. **Attach to Existing Route (`route_id`, including seeded `personal`):** Runs synthesis immediately against that route and deletes the staged inbox file.
2. **New Project (`name`, `parent: "privat" | "projects"`, `gitInit: boolean`):**
   - Sanitizes `name` (NFC, strips `/`, forbids leading `.`, max 64 chars) and validates `resolveSafePath` under chosen root. If directory already exists without a route, attaches cleanly without clobbering files.
   - Scaffolds `.meetings/`, `.meetings/raw/`, `.todos/README.md`, `.meetings/timeline.md`, `README.md`, and `.gitignore` (ignoring `.meetings/raw/`); runs `git init -b main` if `gitInit === true`.
   - Registers the new route in `routes.yaml` under the serialized mutex, executes synthesis, and deletes the staged inbox file.
