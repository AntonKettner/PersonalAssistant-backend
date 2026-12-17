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
  - Snooze (`snooze=`) and category (`cat=`) are extra marker tokens set by `set` edits (`snoozedUntil` / `category`, null clears) through `spliceMarkerTokens`; a to-do `set` may combine them with other changes, a wish's must stand alone and needs its own headline marker (`snoozable`, `markerTokenWishLine` in `packages/backend/src/automations/wishesEdit.ts`). Token, adoption and extraction detail: `docs/reference/list-items.md`.
- **To-Dos (`packages/backend/src/todos/parser.ts`, `packages/backend/src/todos/adopt.ts`, `packages/backend/src/todos/todos.ts`, `packages/backend/src/todos/todosEdit.ts`):** CommonMark AST parser supporting 4 statuses (`- [ ]` `open`, `- [/]` `partly`, `- [x]` `done`, `- [-]` `parked`), direct `- Note: …` sub-bullets, nested tasks, wish links (`linkedWishIds`, `wishCoverage`), and hard breaks.
  - Silent adoption saves a permanent pre-adoption snapshot in `.personal-assistant/history/pre-adoption/` and skips while editor sessions are open (`createTodoSessions`).
- **Wishes (`packages/backend/src/automations/wishesMarkdown.ts`, `packages/backend/src/automations/wishesAdopt.ts`, `packages/backend/src/automations/wishesEdit.ts`):** 4 active statuses (`open`, `partly`, `done`, `parked` as `⏸️` or `[-]`; legacy `🔁` maps to `open`), GFM/emoji markers, `- Note: …` sub-bullets (excluded from `detailMd`), review lines (`Change:` / `Council:`), multi-source badges (`wish.sources`), and derived status rollup from linked to-dos across project + sub-projects (`linkedTodos`, `derivedStatus`, `effectiveStatus`).
- **Waiting for you** and **Waiting on** (`waitOn=`) exclude each other. See `docs/reference/list-items.md`.
- **AI-derived provenance:** `listDerivedItems` / `derivedTodoFrom` / `derivedWishFrom` (`packages/backend/src/core/activityIndex.ts`) set `derivedFrom` on `GET /api/todos` items and wishes while a to-do's wording, note and wish links, or a wish's headline and note, still match the creating meeting/thread `stored` event; a status tick keeps it.
- **Item origin:** `itemOrigin` (same file) sets `origin` on listed to-dos and wishes and keeps it through edits: `{ kind: "thread", threadId, title, link }` or `{ kind: "meeting", noteId, title }` from the creating `stored` event, or `{ kind: "user" }` when the item's first logged event is an app add (`listUserAddedItems`). Adopted file lines and legacy items get none; a copied marker gets none.

## Item Content Rules, List Cleanup & Combining (`packages/backend/src/core/itemText.ts`, `packages/backend/src/core/tidyList.ts`)
- An item is one plain owner-facing sentence with at most `MAX_SUB_POINTS` (3) short sub-points; no engineering trail (hashes, branches, scores, paths, test counts). `ITEM_TEXT_RULES` sits in both extraction prompts; validation runs `cleanItemTitle` / `cleanSubPoint`. Due phrases `keptPhrases` recognizes (English forms plus `[due: …]`) and Markdown links survive cleanup; an item's own source suffix does not.
- `pa lists tidy` (`POST /api/lists/tidy`) proposes a rewrite without writing; `--apply` saves exactly the stored proposal through the sheet file write. Structured sheet ops (combine as a `{ lines, title? }` selection, move, sub-point append) live in `packages/backend/src/core/sheetOperation.ts` and `packages/backend/src/core/mergeItems.ts`; only the backend builds the merged marker (`merged=`).
- Full rules, tidy/apply flow and combine semantics: `docs/reference/list-items.md`.

## Single Writer, Activity Log & Undo (C3, C6, THR-13)
- **Project lock (`packages/backend/src/core/projectLock.ts`):** Per-project FIFO adopt-to-apply mutex (`withProject`) shared by thread extraction, meeting extraction, app edits, and undo.
- **Writer (`packages/backend/src/core/writer.ts`):** Pure writers for to-dos, wishes, and timeline plus stateful `storeAndApply`, cross-file ID removal, open-editor deferral, and sweeper reconciliation.
  - A new item for an existing heading goes at the end of that heading's own items, before the next heading of any level (`sectionEnd`), so it never lands under a deeper `###`/`####` subheading; user-made headings of every level keep their line, level and order through sheet saves, item edits and merges.
- **Activity log & SQLite index (`packages/backend/src/core/activityLog.ts`, `packages/backend/src/core/activityIndex.ts`):** Append-only `.personal-assistant/log/YYYY-MM.jsonl` synced incrementally via `project_log_cursor` (byte offset + mtime) into migration 11/15 tables (`activity_events`, `item_index`, `item_tombstones`, `project_log_cursor`).
- **Item history** (`core/workChanges.ts`, `core/activityApi.ts`) follows permanent IDs, merged wishes and linked tasks. Unsafe rows stay editable without history. A deleted copy gets a `deleted-` key to protect the owner. See [agent access](../agent-work.md).
- **Activity API & Undo (`packages/backend/src/core/activityApi.ts`):** `GET /api/activity` (first-page `total` and `byProject`, keyset pagination via `cursor`/`before`, multi-project filters that include sub-projects) and `POST /api/activity/undo` with per-item and whole-source undo across all 6 item kinds (`todo.add`, `todo.done`, `wish.add`, `wish.status`, `wish.detail`, `progress.add`).
  - Returns structured refusal codes from `UndoRefusalReasonSchema` (12 codes, e.g. `changed_by_user`, `changed_by_later_entry`, `file_readonly`, `has_children`, `editor_open`, `already_undone`).
- **Sheet file writes** (`packages/backend/src/core/sheetFile.ts`, `packages/backend/src/todos/todosFile.ts`, `writeWishesFile` in `chatWishes.ts`) preserve existing markers. Only `restore` can reinstate a deleted run. See `docs/reference/list-items.md` for ownership and replay checks.
- **Legacy migration (`packages/backend/src/core/ownershipMigrator.ts`):** One-way migrator from pre-C3 multi-store ownership fields.

## Thread Extraction Pipeline (C0, C4)
- **Orchestrator (`packages/backend/src/automations/chatWishes.ts`):** Polls T3 threads into project inbox, enforces C0 exponential failure backoff (pauses after 5 consecutive failures; a manual fold bypasses the pause and resets the count on success or an empty inbox), caps threads at 80% of daily budget to preserve 20% meeting headroom, and yields to pending meetings.
- **Inbox, digest & extractor:**
  - **Set-aside rule:** three helpers in `packages/backend/src/core/setAside.ts`: `isSetAside` (parked, or not done and snoozed ahead) for wishes and `setAsideTodoLines` (parked to-dos and their nested tasks) feed the digest (listed without ids), validators (re-adds rejected) and writer replay; meeting re-extraction keeps an item that is parked or still carries a `snooze=` token, expired or not (`isUserMarked`). Detail: `docs/reference/list-items.md`.
  - `packages/backend/src/core/inbox.ts` (migration 12 `inbox_ack`, reads legacy `.chat-wishes/cache.md` or `.personal-assistant/inbox/YYYY-MM.jsonl`).
  - `packages/backend/src/core/digest.ts` (~40k-token budget) -> `packages/backend/src/core/extractThreads.ts` (flat structured schema, quote checks, `lastStatusTs` ordering).
- **Deleted legacy trap:** Do NOT look for old whole-file wishes merge (`foldPrompt` / `FoldSchema` / `MIN_KEPT_RATIO`) or C2 multi-store ownership sync (`applyNoteOwnershipUpdates`, `pendingTodos`) — both were replaced in C3/C4.

## Targeted Tests
- `TMPDIR=/tmp bun test packages/backend/test/registry.test.ts packages/backend/test/fileMap.test.ts packages/backend/test/projectTree.test.ts packages/backend/test/parentSuggestions.test.ts`
- `TMPDIR=/tmp bun test packages/backend/test/parserAdoption.test.ts packages/backend/test/writerLog.test.ts packages/backend/test/threadsExtraction.test.ts packages/backend/test/activityApi.test.ts`
- `TMPDIR=/tmp bun test packages/backend/test/todos.test.ts packages/backend/test/todosEdit.test.ts packages/backend/test/chatWishes.test.ts packages/backend/test/wishesMarkdown.test.ts`
- `TMPDIR=/tmp bun test packages/backend/test/itemText.test.ts packages/backend/test/tidyList.test.ts packages/backend/test/listText.property.test.ts packages/backend/test/todoMarkdown.property.test.ts`
