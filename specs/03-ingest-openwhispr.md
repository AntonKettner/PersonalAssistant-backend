# 03 — OpenWhispr Ingest, Shared Router & JSON-Out Opus Synthesis

## 1. Per-Poll Read-Only OpenWhispr Contract (`packages/backend/src/ingest/openwhispr/db.ts`)

Targets OpenWhispr `1.11.0` (`~/Library/Application Support/open-whispr/transcriptions.db`).

- **Open & Close Per Poll:** Never hold a persistent reader handle across intervals. Each poll opens `new Database(dbPath, { readonly: true })`, sets `PRAGMA busy_timeout = 3000`, reads inside a short transaction, and closes immediately. On busy/open error, log and skip cleanly without copying WAL files.
- **Startup Schema Check:** `PRAGMA table_info` verifies `folders` (`id, name, space_id, account_id, deleted_at`), `notes` (`id, title, content, enhanced_content, transcript, note_type, folder_id, space_id, account_id, created_at, updated_at, deleted_at`), and `speaker_mappings` (`note_id, speaker_id, display_name`).
- **Consistent Account & Folder Scope:** Target folders = configured `folder_id` (or `folders.name = openwhispr.meetings_folder`) **UNION** all `route.openwhispr_folders`, filtering `deleted_at IS NULL` and optional `space_id` / `account_id` across every OpenWhispr read path.

---

## 2. Seeding & Note-Status Transition Table (`watcher.ts`)

In-memory `Set<number>` tracks active synthesis runs (`note_sync_state` persists resting states only).

1. **Per-Folder First-Run Seeding:** Controlled per matched folder via `kv_state('openwhispr_seeded_folder:<folder_id>')`. When unset, insert existing matched notes in that folder as `preexisting` (`attempts = 0`), then set `'1'`.
2. **Note-Status Transition Table (Only `unseen` and `active` transition automatically; `preexisting`, `done`, `failed`, and `needs_triage` change only on explicit user action):**

| Current Status | Automatic Poll Event | Result | Explicit User Action |
| --- | --- | --- | --- |
| `unseen` | In matched folder | Upsert `active`, `attempts = 0` | — |
| `active` | Transcript hash changed | Update hash, `attempts = 0`, keep `routed_project_id` | `/retry` -> run immediately |
| `preexisting` | Poll / hash change | Update `transcript_sha256` only; stay `preexisting` | `/meetings/sync { noteId }` -> `active` |
| `done` | Poll / hash change | Update `transcript_sha256` only; stay `done` | `/meetings/sync { forceResync: true }` -> `active` |
| `failed` | Poll / hash change | Update `transcript_sha256` only; stay `failed` | `/meetings/:noteId/retry` -> `active`, `attempts = 0` |
| `needs_triage` | Poll / hash change | Re-stage if hash changed; stay `needs_triage` | `/triage/:id/apply` -> `active` / `preexisting` |

3. **Eligibility & Backoff:** `active` notes run when `wordCount >= min_words`, `now - last_seen_change_at >= quiet_window_sec * 1000`, `activeBundleIds` from `macos-helper mic-in-use` excludes `"com.gizmolabs.openwhispr"`, and `next_retry_at <= now`. Cooldown defers per [01 §4](./01-config-state-middleware.md) without incrementing `attempts`; per-item errors (`transient` / `invalid_output`) increment `attempts` (`60s`, `300s`, `900s`) until `max_attempts` (`3`) -> `failed` + `inbox.updated`.

---

## 3. Transcript Rendering (`render.ts`)

- Parse `transcript` JSON (`[{ text, source, timestamp, speaker }]`), degrading to plain text on malformed input.
- Map `source === "mic"` -> `config.self_label`; else `speaker_mappings.get(speaker)` -> `Speaker 1`, `Speaker 2`, etc.
- Coalesce consecutive chunks by same speaker within `5.0s`, format `[MM:SS]` (or `[HH:MM:SS]`), and prepend YAML frontmatter (`openwhispr_id`, `created_at`, `routed_project`, `participants`).

---

## 4. Unified Document Router (`packages/backend/src/core/router.ts`)

Shared by OpenWhispr ingestion and Downloads triage:

1. **Tier 1 (Deterministic, `confidence = 1.0`):** Matches ONLY (a) `route.openwhispr_folders`, (b) explicit tag `[tag]` or `(?<![#\w])#([A-Za-z0-9][A-Za-z0-9_-]*)` in `title` or first 3 lines of `content` (excluding Markdown headings), or (c) unique `route.domains` match (`WhereFroms` URLs). Multi-route ties fall through to Tier 2.
2. **Tier 2 (`complete("classification", ..., meetingClassificationSchema(routeIds), deadlineMs)`):** Supplies `route.people` and `route.keywords` strictly as Tier-2 hints over bounded `<untrusted_transcript>` slices (start 1,500 / mid 1,000 / end 1,500 chars); `meetingClassificationSchema(routeIds)` (base `MeetingClassificationSchema`) constrains `project_id` to active route IDs.
3. **Tier 3 (Gate):** If `project_id === null` or `confidence < config.router.min_confidence` (`0.85`), stage rendered note to `stateDir/inbox/`, upsert `triage_items` (`pending`), set `needs_triage`, and emit `inbox.updated`. Clean routing clears stale `pending` triage rows and removes `staged_path`.

---

## 5. Global Serialized JSON-Out Opus Synthesis (`executor.ts`)

All synthesis runs execute through a single global FIFO async queue inside `pa-backend`:

1. **Confinement & Raw Auto-Exclude:** Resolve **all four repo paths** (`raw_output_path`, `note_output_path`, `todos_path`, `timeline_path`) via `resolveSafePath(..., [route.root_path])`. If `assertRawPathGitSafe` finds an untracked file not yet ignored inside git, append the `<gitRoot>`-relative POSIX path of `raw_transcripts_dir/` to `git rev-parse --path-format=absolute --git-path info/exclude` and re-verify. Only if already tracked in git (or git error), stage note, upsert `pending` triage, transition to `needs_triage`, and emit `inbox.updated`. Write raw transcript atomically via `resolveSafePath`.
2. **Tool-Free JSON-Out Call (`SynthesisOutputSchema`):** Call `complete("synthesis", prompt, SynthesisOutputSchema, config.providers.definitions.anthropic.timeout_sec * 1000)` with `<untrusted_transcript>`, `route.instructions`, and existing `todos_path`/`timeline_path` snippets.
3. **Todo/Timeline Ownership & Idempotent Apply:**
   - **Pre-Write Check & Backups:** Re-check live OpenWhispr `transcript_sha256` (abort without writes if changed, keeping `active`). Back up existing note, `todos_path`, and `timeline_path` into `backups/<run_id>/`. Sanitize `todo_adds`, `todo_completes`, and `timeline_entries[].event` through **`toSingleLine()`** (stripping comments, headings, fake checkboxes, and extra lines).
   - **Todos Ownership (`todos_path`):** PA owns only open `- [ ]` lines carrying `<!-- pa:n<note_id> -->`; the user owns all checked (`- [x]`) or untagged lines. On re-sync, replace/update only open lines tagged `<!-- pa:n<note_id> -->`, skip any `todo_add` whose normalized text already exists for that note (open or `[x]`) so completed tasks never resurrect, and never touch `[x]` or untagged lines.
   - **`todo_completes`:** Scans all `- [ ]` and `- [x]` lines in `todos_path` (stripping trailing `<!-- pa:n<id> -->` before exact trimmed comparison): flips an exact unique open `- [ ]` match to `- [x]` (`"applied"`); logs `"already_done"` if exclusively `[x]`; else logs `"unapplied"`.
   - **Timeline (`timeline_path`):** Replaces (or appends) the bounded block `<!-- pa:note:<note_id> --> ... <!-- /pa:note:<note_id> -->`.
   - Builds `## Task & Timeline Updates Applied` Markdown audit table and writes `note_output_path` atomically. Crashed applies stay `active` and re-run idempotently.

---

## 6. Simplified Triage (`packages/backend/src/core/triage.ts`)

`POST /api/triage/:id/apply` (`TriageApplySchema`) and `pa triage apply`:
1. **`attach` (`project_id`):** Persists `routed_project_id`, verifies `assertRawPathGitSafe` (`409` if tracked; auto-excludes untracked dirs via `info/exclude`), marks triage `resolved`, runs synthesis, and deletes `staged_path`.
2. **`new_project` (`name`, `parent`, `git_init`):** NFC-normalizes & slugifies `name`, validates the candidate route with **`loadValidated()`** inside the settings mutex **before** creating any directories on disk, then scaffolds `.meetings/`, `.meetings/raw/`, `.todos/README.md`, `.meetings/timeline.md`, `README.md`, `.gitignore` (`git init -b main` if `git_init`), atomically saves `routes.yaml`, persists `routed_project_id`, marks triage `resolved`, runs synthesis, and deletes `staged_path`.
3. **`dismiss`:** Marks triage `dismissed`, transitions `note_sync_state.status = 'preexisting'`, and deletes `staged_path`.
