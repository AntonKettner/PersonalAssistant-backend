# Wishes, To-Dos, Registry, Writer & Activity Log (`backend/`)

## Architecture (Post C0–C6 + Slices 6–7)
Every project's to-dos, wishes, and timeline flow through **one** registry, **one** file map, **one** per-project FIFO lock, **one** writer, and **one** append-only activity log indexed in SQLite.

## Project Registry, Nesting & File Map (C1a, C1b, Slices 6–7)
- **Registry (`packages/backend/src/core/registry.ts`):** Single project list in SQLite (`project_registry`, `project_alias`, migration 9) unifying `routes.yaml` routes, T3 projects, and manually added Wishes folders.
  - Stable IDs (`SlugIdSchema`), aliases on move/rename, `t3_status` (`verified | ambiguous | missing`), `wishesEligible`.
  - Tri-state `parentOverride` (`""` explicit top-level detach, `null` automatic filesystem nesting, `<parentId>` manual parent) with cycle detection (`setParentResult`).
- **AI parent suggestions (`packages/backend/src/core/parentSuggestions.ts`):** Migration 13 (`project_parent_suggestions`), wired via `registry.onInserted` in `packages/backend/src/main.ts`.
  - Uses metadata-first candidate ranking, cycle/staleness guards, and manual-parent reconciliation.
- **Folder & file map (`packages/backend/src/core/fileMap.ts`):** Manages per-project `.personal-assistant/` (`config.yaml`, `.git/info/exclude`, `history/` backups).
  - Merges discovered `.todos/` / `.chat-wishes/` / `.meetings/` with overrides and enforces the 3-tier write policy (`file_write_allowances`, migration 10).
- **Catalog (`packages/backend/src/core/catalog.ts`):** Read-only project catalog facade used by routing and threads.

## Markers, AST Parser & Silent Adoption (C2, C4, THR-11)
- **Markers (`packages/backend/src/core/markers.ts`):** Canonical grammar `<!-- pa id=<id> [n=<noteId>] [w=<wishId>[,...]] [cov=partial|full] [<extra>] -->`, legacy `pa:n` support, lossless unknown-token preservation, BOM-invariant ownership hashes.
  - Snooze is the extra token `snooze=<ISO, second precision>` (`markerSnooze`, `withSnoozeToken`); `set` edits take `snoozedUntil` (null clears), stamp an id on an unmarked task, and leave every other byte of the line as it was. A snooze-only edit writes no activity events, so it never blocks undo or moves item ownership to the app. It also leaves the file's other unmarked tasks unadopted (`adoptOthers: false`), and any first marker goes on through adoption's own `stampedTaskLine` in `todos/adopt.ts`, so it is refused where adoption would skip the line and takes a pre-adoption snapshot first.
- **To-Dos (`packages/backend/src/todos/parser.ts`, `packages/backend/src/todos/adopt.ts`, `packages/backend/src/todos/todos.ts`, `packages/backend/src/todos/todosEdit.ts`):** CommonMark AST parser supporting 3 statuses (`- [ ]` `open`, `- [/]` `partly`, `- [x]` `done`), direct `- Note: …` sub-bullets, nested tasks, wish links (`linkedWishIds`, `wishCoverage`), and hard breaks.
  - Silent adoption saves a permanent pre-adoption snapshot in `.personal-assistant/history/pre-adoption/` and skips while editor sessions are open (`createTodoSessions`).
- **Wishes (`packages/backend/src/automations/wishesMarkdown.ts`, `packages/backend/src/automations/wishesAdopt.ts`, `packages/backend/src/automations/wishesEdit.ts`):** 3 active statuses (`open`, `partly`, `done`; legacy `🔁` maps to `open`), GFM/emoji markers, `- Note: …` sub-bullets (excluded from `detailMd`), review lines (`Change:` / `Council:`), multi-source badges (`wish.sources`), and derived status rollup from linked to-dos across project + sub-projects (`linkedTodos`, `derivedStatus`, `effectiveStatus`).
- **AI-derived provenance:** `listDerivedItems` / `derivedTodoFrom` / `derivedWishFrom` (`packages/backend/src/core/activityIndex.ts`) set `derivedFrom` on `GET /api/todos` items and wishes while a to-do's wording, note and wish links, or a wish's headline and note, still match the creating meeting/thread `stored` event; a status tick keeps it.

## Item Content Rules & List Cleanup (`packages/backend/src/core/itemText.ts`, `packages/backend/src/core/tidyList.ts`)
- **Rule:** an item is one plain owner-facing sentence; at most `MAX_SUB_POINTS` (3) sub-points, each a short fact for the owner (`Installed Dec 8`, `Waiting on you: pick a design`). No commit hashes, branches, council/review scores, model names, file paths, quota numbers, test counts, slice/issue bookkeeping, and no `(<source title>)` suffix.
- **Where it holds:** `ITEM_TEXT_RULES` is in both extraction prompts (`buildThreadExtractionPrompt`, `buildMeetingExtractionPrompt`); the thread prompt no longer asks for `Change:` / `Council:` details. Validation runs `cleanItemTitle` on `wish.add` / `todo.add` text (with the entry's thread title as a known source) and `cleanSubPoint` on `wish.detail`, rejecting trail-only details as `technical_detail`. `applyItemsToWishFile` skips a `wish.detail` once a wish has 3 non-`Note:` sub-bullets (`detail_limit`).
- **Engineering trail:** there is no event field for it; it stays reachable only through each logged item's verbatim `quote` and its thread/meeting source. Nothing new is written to the Markdown files.
- **Source links:** new wishes get no `([title](<link>))` suffix and no template legend (`TEMPLATE` is `# Chat wishes`). The app's source chip comes from metadata: `enrichWishSources` fills `wish.source` / `sources` from applied thread/meeting events, and the marker's `n=<noteId>` names a meeting. `derivedWishFrom` matches both the plain headline and the legacy suffixed one (`wishHeadlineWithSource` survives only for that).
- **`From [thread](url)` group lines:** no current code writes them (the deleted C4-era fold did). They are kept, and parsed as section sources, because items adopted from those legacy files carry no thread in their pa marker or activity data; the cleanup leaves them in place.
- **Parser parity:** markers, status glyphs, checkboxes, `- Note:` lines, `Change:` / `Council:` parsing and fences are unchanged; old files still read the same.
- **Cleanup (`pa lists tidy`):** `POST /api/lists/tidy { root, list: "wishes" | "todos", file? }` reads the writable file, rewrites it with `tidyListText` (provider chain via `tidyCompressor`, feature `automation:listTidy`, then the same post-check; a model title that adds a rule break falls back to the deterministic clean) and returns `{ path, file, revision, changed, text, diff }` without writing. It keeps every PA marker on its line, statuses, headings, item order, `Note:` lines, marked sub-bullets, nested tasks and multi-line items; it drops the legend paragraph and throws `TidyListError` (409) if ids, statuses or headings would change.
  - Dry run (default): `bun packages/cli/src/main.ts lists tidy --root <project root> [--todos [--file <rel>]]` prints the unified diff and writes nothing.
  - Apply: add `--apply`; the CLI begins an edit lease, saves the proposal through `POST /api/chat-wishes/file` or `/api/todos/file` at the proposal's `revision` (stale → 409, nothing written), then ends the lease. The sheet write logs the usual `wish.set` / `todo.set` events, so a rewritten item loses its AI-derived mark.

## Single Writer, Activity Log & Undo (C3, C6, THR-13)
- **Project lock (`packages/backend/src/core/projectLock.ts`):** Per-project FIFO adopt-to-apply mutex (`withProject`) shared by thread extraction, meeting extraction, app edits, and undo.
- **Writer (`packages/backend/src/core/writer.ts`):** Pure writers for to-dos, wishes, and timeline plus stateful `storeAndApply`, cross-file ID removal, open-editor deferral, and sweeper reconciliation.
- **Activity log & SQLite index (`packages/backend/src/core/activityLog.ts`, `packages/backend/src/core/activityIndex.ts`):** Append-only `.personal-assistant/log/YYYY-MM.jsonl` synced incrementally via `project_log_cursor` (byte offset + mtime) into migration 11/15 tables (`activity_events`, `item_index`, `item_tombstones`, `project_log_cursor`).
- **Activity API & Undo (`packages/backend/src/core/activityApi.ts`):** `GET /api/activity` (keyset pagination `limit`/`cursor`/`before`, `hasMore`, `nextCursor`, multi-project filtering by `projectId`/`projectIds`/`projectRoot`/`projectRoots` with parent-includes-subprojects expansion, batched SQL & cached file AST checks) and `POST /api/activity/undo` with per-item and whole-source undo across all 6 item kinds (`todo.add`, `todo.done`, `wish.add`, `wish.status`, `wish.detail`, `progress.add`).
  - Returns structured refusal codes from `UndoRefusalReasonSchema` (12 codes, e.g. `changed_by_user`, `changed_by_later_entry`, `file_readonly`, `has_children`, `editor_open`, `already_undone`).
- **Sheet file writes (`packages/backend/src/core/sheetFile.ts`, `packages/backend/src/todos/todosFile.ts`, `writeWishesFile` in `chatWishes.ts`):** The app's sheet saves whole files; the text keeps the file's BOM and line endings, may only keep or drop existing PA markers (never mint, edit or copy one), must parse, and is diffed into the same activity events item edits log.
- **Legacy migration (`packages/backend/src/core/ownershipMigrator.ts`):** One-way migrator from pre-C3 multi-store ownership fields.

## Thread Extraction Pipeline (C0, C4)
- **Orchestrator (`packages/backend/src/automations/chatWishes.ts`):** Polls T3 threads into project inbox, enforces C0 exponential failure backoff (pauses after 5 consecutive failures; manual fold resets), caps threads at 80% of daily budget to preserve 20% meeting headroom, and yields to pending meetings.
- **Inbox, digest & extractor:**
  - `packages/backend/src/core/inbox.ts` (migration 12 `inbox_ack`, reads legacy `.chat-wishes/cache.md` or `.personal-assistant/inbox/YYYY-MM.jsonl`).
  - `packages/backend/src/core/digest.ts` (~40k-token budget) -> `packages/backend/src/core/extractThreads.ts` (flat structured schema, quote checks, `lastStatusTs` ordering).
- **Deleted legacy trap:** Do NOT look for old whole-file wishes merge (`foldPrompt` / `FoldSchema` / `MIN_KEPT_RATIO`) or C2 multi-store ownership sync (`applyNoteOwnershipUpdates`, `pendingTodos`) — both were replaced in C3/C4.

## Targeted Tests
- `TMPDIR=/tmp bun test packages/backend/test/registry.test.ts packages/backend/test/fileMap.test.ts packages/backend/test/projectTree.test.ts packages/backend/test/parentSuggestions.test.ts`
- `TMPDIR=/tmp bun test packages/backend/test/parserAdoption.test.ts packages/backend/test/writerLog.test.ts packages/backend/test/threadsExtraction.test.ts packages/backend/test/activityApi.test.ts`
- `TMPDIR=/tmp bun test packages/backend/test/todos.test.ts packages/backend/test/todosEdit.test.ts packages/backend/test/chatWishes.test.ts packages/backend/test/wishesMarkdown.test.ts`
- `TMPDIR=/tmp bun test packages/backend/test/itemText.test.ts packages/backend/test/tidyList.test.ts`
