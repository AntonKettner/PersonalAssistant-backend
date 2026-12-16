# Meetings Ingest, Extraction & Triage (`backend/`)

## Pipeline Overview (OpenWhispr SQLite -> Route -> Extract -> Write)
1. **Read-only SQLite ingest (`packages/backend/src/ingest/openwhispr/db.ts`):**
   - Reads OpenWhispr's local SQLite DB (`busy_timeout` 500ms, read-only).
   - Inspects `meeting_sessions` via `sqlite_master`; every session for a note must be `finalized` before ingest proceeds.
   - A `done` or `failed` note whose `MAX(published_rev)` exceeds the larger of `note_sync_state.applied_rev` and `attempted_rev` re-activates for re-extraction (`observe` in `watcher.ts`).
2. **Watcher & scheduler (`packages/backend/src/ingest/openwhispr/watcher.ts`):**
   - Polls on the live configured interval; persists `forceResync` / `reextract` run modes across scheduling deferrals (ineligible, recording, mic in use); open list editors defer only the list writes (writer replay) and merge/reassign cleanup (`openwhispr_pending_cleanup:`).
   - Reads the app's heartbeat file (`readHeartbeat` / `heartbeatFresh`, replacing `macos-helper` mic-in-use for the app's own bundle while fresh) to defer LLM synthesis during active recordings.
   - Requeues on `RouteChangedError` while preserving replay state; runs backoff (`10m -> 30m -> 2h -> 6h`).
   - Enforces the global daily cap (200) on scheduled work (explicit runs and triage skip it), while `packages/backend/src/automations/chatWishes.ts` stops thread extraction at 80% to preserve 20% meeting headroom.
   - Owns `watcher.writer` (`packages/backend/src/core/writer.ts`); `registry` (`packages/backend/src/core/registry.ts`) is instantiated in `packages/backend/src/main.ts` and passed to `watcher` and `chatWishes`; `packages/backend/src/api/server.ts` reaches it as `watcher.registry`.
3. **Routing (`packages/backend/src/core/router.ts`, `packages/backend/src/core/catalog.ts`):**
   - Matches notes against registered projects/routes (folder, title, participants, LLM classification); unresolved notes go to Inbox for triage.
4. **Unified C5 extraction (`packages/backend/src/core/extractMeetings.ts`):**
   - Replaces legacy synthesis with flat `MeetingExtractionSchema`: `summary_md` plus `todo.add`, `todo.done`, `wish.add`, `wish.status`, `wish.detail`, and `progress.add`.
   - Enforces verbatim quote checks, local refs (`n1`), `from` snapshot retention, and re-extract digest filtering via `packages/backend/src/core/digest.ts`.
   - Uses per-source-kind model overrides (`models.meetings`) and provider-specific timeouts.
5. **Execution & rendering (`packages/backend/src/ingest/openwhispr/executor.ts`, `packages/backend/src/ingest/openwhispr/render.ts`):**
   - Applies extracted items through `packages/backend/src/core/writer.ts` under the project FIFO lock (`packages/backend/src/core/projectLock.ts`).
   - Forced resync of unchanged meetings performs 0 LLM calls and 0 ID changes.
   - Supports crash-resume via `StoredReplayRef` and resumable editor-aware merge/reroute cleanup (covering wishes, to-dos, timeline, raw transcript, and meeting note).
   - Enforces Git safety (`packages/backend/src/core/safety.ts`, `packages/shared/src/paths.ts`): checks exact temp paths (`.pa-*.tmp`) against Git ignore before writing raw transcripts; tracked notes/raw transcripts are always refused.

## Triage (Attach, Merge, New Project, Dismiss)
- **Core logic (`packages/backend/src/core/triage.ts`):** Plain function handling `attach`, `merge` (review-new-project items only), `new_project`, and `dismiss`.
  - `dismiss` of a `choose_project` item sets the note back to `preexisting` (untracked); the meeting DTO's `dismissed` (a `preexisting` note with a dismissed triage item, `DISMISSED` in `packages/backend/src/api/server.ts`) keeps it in `GET /api/history`, and `POST /api/meetings/:id/reassign` `assign`/`create_project` still files it.
  - Validates the source OpenWhispr note exists before scaffolding.
  - Auto-project cleanup (`removeScaffold`) deletes only unchanged scaffold files (`isAllowedScaffoldFile`: default README, `.gitignore` and stub headers, empty PA lists, unmodified `.personal-assistant/config.yaml`, and monthly logs by name, whatever they hold) and hash-verified owned backups, and keeps the folder when anything else is there.
  - Serializes route/registry changes through `settings.updateRoutes`; the crash-recovery journal (`project_registry.pending_routes` in `kv_state`, `stageRoutes`/`clearPendingRoutes` in `packages/backend/src/core/registry.ts`) is wired only on `PUT /api/routes`.

## Cross-Repo Connection (`app/` <-> `backend/`)
- App writes `meeting_sessions` (`published_rev`, `state='finalized'`) and heartbeat via `app/src/helpers/meetingEngine/repository.js` and `app/src/helpers/meetingEngine/heartbeat.js`.
- App queries sync state and triggers triage/retry via `app/src/helpers/paMeetingFiling.js` and `app/src/helpers/paThreadsIpc.js` -> `GET /api/history`, `GET /api/inbox`, `GET /api/meetings/:noteId`, `GET /api/meetings/projects`, `POST /api/meetings/:noteId/retry`, `POST /api/meetings/:noteId/reassign`, `POST /api/meetings/:noteId/actions`, `POST /api/triage/:id/apply` (`POST /api/meetings/sync` is CLI-only).

## Targeted Tests
- `TMPDIR=/tmp bun test packages/backend/test/meetingsExtraction.test.ts packages/backend/test/routing.test.ts packages/backend/test/backend.test.ts`
- `TMPDIR=/tmp bun test packages/backend/test/api.test.ts packages/backend/test/writerLog.test.ts`
