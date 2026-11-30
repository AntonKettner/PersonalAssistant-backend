# 03 — OpenWhispr Ingest, Shared Router & JSON-Out Opus Synthesis

## 1. Per-Poll Read-Only OpenWhispr Contract (`packages/backend/src/ingest/openwhispr/db.ts`)

Targets the OpenWhispr PA fork ([07](./07-openwhispr-fork.md), upstream `v1.12.2`; stock `1.11.0`+ stays compatible) at `~/Library/Application Support/open-whispr/transcriptions.db`.

- **Open & Close Per Poll:** Never hold a persistent reader handle across intervals. Each poll opens `new Database(dbPath, { readonly: true })`, sets `PRAGMA busy_timeout = 500` (inside the `1s` supervised exit budget), reads inside a short transaction, and closes immediately. On busy/open error, log and skip cleanly without copying WAL files.
- **Startup Schema Check:** `PRAGMA table_info` verifies `folders` (`id, name, space_id, account_id, deleted_at`), `notes` (`id, title, content, enhanced_content, transcript, note_type, folder_id, space_id, account_id, created_at, updated_at, deleted_at`), and `speaker_mappings` (`note_id, speaker_id, display_name`).
- **Optional Meeting Sessions (app sections mode):** Each read checks `sqlite_master` for `meeting_sessions` (stock DBs without it keep working). When present (`note_id`, `state`, `published_rev` required, else the read fails closed), every scoped note gets `session = { finalized: <every row of the note is 'finalized'>, publishedRev: MAX(published_rev) }`, or `null` without rows.
- **Recording Heartbeat:** `userData/pa-recording-state.json` (next to `transcriptions.db`) `{ meeting: { noteId, sessionId, state } | null, rollingCache, bundleId, pid, updatedAt }`, written by the app every 5 s while a meeting records/drains or the rolling cache runs; fresh when `updatedAt` is < 30 s old.
- **Consistent Account & Folder Scope:** Target folders = configured `folder_id` (or `folders.name = openwhispr.meetings_folder`) **UNION** all `route.openwhispr_folders`, filtering `deleted_at IS NULL` and optional `space_id` / `account_id` across every OpenWhispr read path.

---

## 2. Seeding & Note-Status Transition Table (`watcher.ts`)

In-memory `Set<number>` tracks active synthesis runs (`note_sync_state` persists resting states only).

1. **Per-Folder First-Run Seeding:** Controlled per matched folder via `kv_state('openwhispr_seeded_folder:<folder_id>')`. When unset, insert existing matched notes in that folder as `preexisting` (`attempts = 0`), then set `'1'`. Notes with a `meeting_sessions` row are never seeded `preexisting`; they start `active`.
2. **Note-Status Transition Table (Only `unseen`, `active` and a republished `done` transition automatically; `preexisting`, `failed`, and `needs_triage` change only on explicit user action):**

| Current Status | Automatic Poll Event | Result | Explicit User Action |
| --- | --- | --- | --- |
| `unseen` | In matched folder | Upsert `active`, `attempts = 0` | — |
| `active` | Transcript hash changed | Update hash, `attempts = 0`, keep `routed_project_id` | `/retry` -> run immediately |
| `preexisting` | Poll / hash change | Update `transcript_sha256` only; stay `preexisting` | `/meetings/sync { noteId }` -> `active` |
| `done` | Poll / hash change | Update `transcript_sha256` only; stay `done` — **except** when `MAX(published_rev)` of its sessions exceeds `note_sync_state.applied_rev`: -> `active`, `attempts = 0`, re-synthesized | `/meetings/sync { forceResync: true }` -> `active` |
| `failed` | Poll / hash change | Update `transcript_sha256` only; stay `failed` | `/meetings/:noteId/retry` -> `active`, `attempts = 0` |
| `needs_triage` | Poll / hash change | Re-stage if hash changed; stay `needs_triage` | `/triage/:id/apply` -> `active` / `preexisting` |

3. **Eligibility & Backoff:** `active` notes run when every `meeting_sessions` row of the note is `finalized` (checked for polling, `/meetings/sync` and `/retry` alike; explicit actions skip only the quiet window), `wordCount >= min_words`, `now - last_seen_change_at >= quiet_window_sec * 1000`, `activeBundleIds` from `macos-helper mic-in-use` excludes every `openwhispr.bundle_ids` entry (default `com.gizmolabs.openwhispr`, `com.personalassistant.openwhispr`), and `next_retry_at <= now`. While the heartbeat is fresh it replaces mic-in-use for its own `bundleId`: `meeting != null` defers all ingest, `meeting = null` ignores that bundle's mic use (the rolling cache alone never defers); other bundle ids still use mic-in-use. A successful apply stores the note's `MAX(published_rev)` as `applied_rev`. Notes wait out a provider cooldown without incrementing `attempts`; every [01 §4](./01-config-state-middleware.md) error kind except `quota` increments `attempts` (`60s`, `300s`, `900s`) until `max_attempts` (`3`) -> `failed` + `inbox.updated` (surfaced in `failedMeetings`).

---

## 3. Transcript Rendering (`render.ts`)

- Parse `transcript` JSON (`[{ text, source, timestamp, speaker }]`), degrading to plain text on malformed input.
- `isSelfMic = source === "mic" && !speaker` -> `config.self_label`; every other chunk is labelled `speaker_mappings.get(speaker)`, else a default (`Mic L` / `Mic R` for stereo `mic-L` / `mic-R`, `Speaker 1`, `Speaker 2`, … for system diarization).
- Coalesce consecutive chunks of the same identity (`isSelfMic ? "mic" : "<source>:<speaker>"`) within `5.0s`, so alternating `mic-L` / `mic-R` stay separate, format `[MM:SS]` (or `[HH:MM:SS]`), and prepend YAML frontmatter (`openwhispr_id`, `created_at`, `routed_project`, `participants`).

---

## 4. Unified Document Router (`packages/backend/src/core/router.ts`)

Shared by OpenWhispr ingestion and Downloads triage:

1. **Tier 1 (Deterministic, `confidence = 1.0`):** Matches ONLY (a) `route.openwhispr_folders`, (b) explicit tag `[tag]` or `(?<![#\w])#([A-Za-z0-9][A-Za-z0-9_-]*)` in `title` or first 3 lines of `content` (excluding Markdown headings), or (c) unique `route.domains` match (`WhereFroms` URLs). Multi-route ties fall through to Tier 2.
2. The classifier ranks project cards by token overlap with the title and transcript slices. Each card contains up to 600 characters drawn from the route ID, name, keywords, people, the first non-heading README or CLAUDE paragraph, and the latest three PA note summaries. The model sees up to 25 cards, and both its selected ID and candidate IDs must appear on those cards.
3. A selected project with confidence at or above `router.min_confidence` (default `0.5`) receives the meeting automatically. Below `router.new_project_below` (default `0.1`), PA scaffolds a project under `roots.privat`, files the meeting, and adds a `review_new_project` item to the inbox. Other results create a `choose_project` item and stage the transcript in the state directory. If PA cannot create the proposed folder, it stages the meeting for project selection.
4. Before publishing, PA refreshes the catalog and checks that the destination still matches. A vanished destination sends the meeting back to triage. For discovered Git projects, PA adds `/.meetings/` and `/.todos/` to the local Git exclude file before writing.
5. `POST /api/meetings/dry-run` and `pa meetings dry-run [--limit N]` classify notes in the configured Meetings folder, newest note ID first, including preexisting notes. They leave project files, routes, provider run history, and the inbox unchanged.

---

## 5. Global Serialized JSON-Out Opus Synthesis (`executor.ts`)

All synthesis runs execute through a single global FIFO async queue inside `pa-backend`:

1. **Confinement & Raw Auto-Exclude:** Resolve **all four repo paths** (`raw_output_path`, `note_output_path`, `todos_path`, `timeline_path`) via `resolveSafePath(candidate, route.root_path, allowedRoots)`. Any confinement failure (or already-tracked raw file in git / git error) transitions cleanly to `needs_triage` (staging note + upserting `pending` triage with reason, never crashing or incrementing `attempts`). If `raw_output_path` is untracked and unignored inside git, call `appendGitExclude(gitRoot, relRawDir)` and re-verify before writing raw transcript atomically.
2. **Tool-Free JSON-Out Call (`SynthesisOutputSchema`):** Call `complete("synthesis", prompt, SynthesisOutputSchema, config.providers.definitions.anthropic.timeout_sec * 1000)` with `<untrusted_transcript>`, `route.instructions`, and existing `todos_path`/`timeline_path` snippets.
3. **Todo/Timeline Ownership & Idempotent Apply:**
   - **Pre-Write Check & Sanitization:** Re-check live OpenWhispr `transcript_sha256` (abort without writes if changed, keeping `active`). Back up existing note, `todos_path`, and `timeline_path` via `resolveSafePath`. Pass model output through **`sanitizeSynthesis()`** (stripping comments/headings/checkboxes and dropping items that reduce to `""`).
   - **Todos Ownership & `todo_completes` (`todos_path`):** PA adds, rewrites, and removes only open `- [ ]` lines carrying `<!-- pa:n<note_id> -->`, skipping any `todo_add` whose normalized text already exists for that note (open or `[x]`) so completed tasks never resurrect. The **one permitted edit** to any other line is flipping `- [ ]` -> `- [x]` on an exact unique `todo_completes` match across `todos_path` (`"applied"`, vs `"already_done"` if exclusively `[x]`, else `"unapplied"`).
   - **Timeline (`timeline_path`):** Replaces (or appends) the bounded block `<!-- pa:note:<note_id> --> ... <!-- /pa:note:<note_id> -->`.
   - Builds `## Task & Timeline Updates Applied` Markdown audit table and writes `note_output_path` atomically. Crashed applies stay `active` and re-run idempotently (keeping `todos_path` and `timeline_path` byte-identical on second run).

---

## 6. Simplified Triage (`packages/backend/src/core/triage.ts`)

`GET /api/meetings/projects` lists both explicit and discovered destinations. `POST /api/triage/:id/apply` accepts these actions.

1. `attach` files a `choose_project` meeting in the selected catalog project. PA checks the output paths and raw transcript Git status before filing.
2. `new_project` validates the explicit route under the settings mutex, creates the project scaffold, saves the route, and files the meeting there. `git_init` optionally initializes Git.
3. `merge` files a `review_new_project` meeting in another catalog project. PA then removes unchanged files and entries it wrote for that note. It removes the source folder and route only if the folder contains only the original scaffold.
4. `dismiss` keeps a reviewed project and its meeting. For a `choose_project` item, it removes the staged copy and returns the note to `preexisting`.
