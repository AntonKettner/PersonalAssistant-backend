# Local HTTP API, Contracts & Boot Lifecycle (`backend/`)

## Runtime Boot & Supervision (`packages/backend/src/main.ts`)
- **Single-writer lock:** Acquires `flock(LOCK_EX | LOCK_NB)` on `stateDir/backend.lock` via `packages/shared/src/lock.ts` (SQLite file locks do not block a second Bun writer).
- **Unix socket:** Binds `0600` `pa.sock` under umask `0177` (`serveApi` in `packages/backend/src/api/server.ts`, `idleTimeout: 0` so SSE streams survive).
  - **Hard 104-byte socket path limit:** Startup exits with code `78` (`EXIT_CONFIG`) if `Buffer.byteLength(socketPath) >= 104` — this is why tests need `TMPDIR=/tmp`.
- **Supervised mode (`PA_SUPERVISED=1`):** Reads newline-delimited `StdinSecretsFrameSchema` frames from Electron via `packages/backend/src/core/secrets.ts`; stdin EOF triggers clean shutdown within `1s`.
- **Settings & reload (`packages/backend/src/core/settings.ts`):** Pure lexical `loadValidated`, `fs.watch` live reload (keeps last-good config on invalid edit), serialized `updateRoutes` mutex. Templates live in `config/config.example.yaml` and `config/routes.example.yaml`.
- **Security & confinement (`packages/shared/src/paths.ts`, `packages/backend/src/core/safety.ts`):** Write/read-time `assertConfinedPath` enforces `target -> routeRoot -> allowedRoots`; `appendGitExclude` is the sole `.git/info/exclude` exception.
- **Sandbox guard:** With `PA_SANDBOX_ROOT` set (the app's Free-Run variant), `assertSandboxed` (`packages/shared/src/paths.ts`) makes `assertConfinedPath`, `atomicWrite`, Git exclude appends and the legacy `.chat-wishes` exclude refuse any path outside the sandbox, `PA_STATE_DIR` and `PA_CONFIG_DIR` (`SandboxViolationError`), and the thread service (`startsBlocked` in `packages/backend/src/threads/service.ts`) refuses every thread start and `t3 project add` with 409 `Threads start from the main app` (`POST /api/threads`, voice dispatch); without it nothing changes. Tests: `packages/backend/test/sandbox.test.ts`.

## Shared Contracts & SQLite Schema (`packages/shared/`)
- **DTOs & Zod schemas:** `packages/shared/src/schemas.ts`, `packages/shared/src/todos.ts`, `packages/shared/src/threads.ts`, re-exported from `packages/shared/src/index.ts`.
- **Database migrations:** `packages/shared/src/sql.ts` holds `STATE_DB_OPEN_PRAGMAS` and ordered `MIGRATIONS` (currently through migration 15: Activity feed `occurred_at` + pagination indexes), applied by `packages/backend/src/core/state.ts`.
- **Child env hygiene:** `packages/shared/src/env.ts` (`buildChildEnv`, `buildProviderEnv`) sanitizes env for every spawned process.

## HTTP Route Families (`packages/backend/src/api/server.ts`)
- **Health, config & SSE:** `GET /api/health`, `GET /api/doctor`, `GET/PUT /api/config`, `GET/PUT /api/routes`, `GET /api/secrets/status`, `POST /api/onboarding/complete`, `GET /api/events` (SSE via `packages/backend/src/api/events.ts`).
- **Meetings & triage:** `GET /api/inbox`, `GET /api/history` (each meeting carries `waiting` as the detail read gives it), `GET /api/meetings/projects`, `GET /api/meetings/:noteId` (`waiting` says why an active meeting isn't filed yet; a failed one gets `paused` while filing is off, else null), `POST /api/meetings/sync`, `POST /api/meetings/dry-run`, `POST /api/meetings/:noteId/retry` (answers `{ status, filingOff }`; with filing off it changes nothing), `POST /api/triage/:id/apply`. Meeting DTOs carry `dismissed` ("Don't file", still fileable by reassign); `GET /api/history` lists those beside tracked meetings.
- **Wishes & project tree:**
  - `GET /api/chat-wishes`, `POST /api/chat-wishes/fold`, `POST /api/chat-wishes/edit/(begin|touch|end)`, `POST /api/chat-wishes/wishes` (alias `POST /api/chat-wishes/items`), `POST /api/chat-wishes/file`, `POST /api/chat-wishes/projects`, `POST /api/chat-wishes/projects/remove`.
  - `GET /api/chat-wishes` gives each project `list.path`: the absolute wishes file the list was read from (after a `.personal-assistant/config.yaml` `map.wishes` override), or `null` when it has none; the app's sheet opens that file first.
  - `POST /api/projects/parent`, `GET/POST /api/projects/parent-suggestions`.
- **To-Dos & Activity:**
  - `GET /api/todos`, `POST /api/todos/edit/(begin|touch|end)`, `POST /api/todos/items`, `POST /api/todos/file`.
  - A saved `POST /api/todos/items` or `POST /api/chat-wishes/wishes` answers `ItemEditResponseSchema` (`packages/shared/src/todos.ts`): `{ ok: true }`, and for an add the created item's marker `itemId` (plus the to-do's `file` as `GET /api/todos` items list it), so the app binds later typing to exactly that item. A to-do add with `after: { line, current }` goes right after that task (and its own sub-points, never a later sibling's) at its indent, so a grouped row typed after a to-do stays in its section; `stale` when that line no longer holds `current`.
  - Agent edits use the same local routes. `strictRevision: true` on `POST /api/todos/items` requires the current whole-file revision even if the desktop snapshot resolver could relocate that row. The `pa-agent-` session prefix is display attribution only.
  - Structured sheet operations (`packages/backend/src/core/sheetOperation.ts`) accept merge selections, a move relative to a sibling ID, an append to a wish’s sub-points, or a delete's Undo (`{ action: "restore", at, run }`: re-inserts the deleted lines at zero-based line `at`). The handler resolves the operation against disk after the revision check. The response includes `text` if PA assigned IDs, which the editor must retain on subsequent saves.
  - Sheet writes (`/api/todos/file`, `/api/chat-wishes/file`, `packages/backend/src/core/sheetFile.ts`): `{ root, session, revision, text, file? }` replaces the whole file under the edit lease and list revision; `200 { revision }`, `409 stale|not_editing`, `422 { error: "unsupported", reason }`, `404 unknown_root|unknown_file`.
  - `GET /api/activity`, `POST /api/activity/undo`. The first page (no `cursor`/`before`) also carries `total` (every group the filter holds, counted by the same `candidateOf` rule that builds the list) and `byProject` (`{ [projectId]: { count, latest } }`, `latest` = newest `occurredAt`); later pages leave both out.
  - `GET /api/activity/history?root&kind=wish|todo&id[&includeSubprojects=false]` → array of one item's recorded changes (`ts`, `kind`, `itemId`, `source`, `actor`, `changes[{field,before,after}]`, …), newest first, deleted items included; `includeSubprojects=false` keeps it to the exact root (the agent CLI always sends it).
  - `POST /api/lists/tidy` (`ListTidyRequestSchema` → `ListTidyResponseSchema`): read-only cleanup proposal for one wishes or to-do file; `404 NOT_FOUND` unknown root/file, `409 CONFLICT` not editable or unsafe rewrite, `503 UNAVAILABLE` provider. Saving goes through the sheet writes above (see `docs/context/wishes-todos-writer.md`).
  - `POST /api/lists/categorize` (`ListCategorizeRequestSchema` → `ListCategorizeResponseSchema`): up to 100 `{ key, text }` items → a category (or null) per key the model returned; writes nothing; `503 UNAVAILABLE` provider. Wish and to-do `set` and `add` edits take `category`; an add writes it in the new item's marker in the same write (see `docs/context/wishes-todos-writer.md`).
- **Threads & voice:**
  - `GET/POST /api/threads`, `GET /api/threads/:id`, `POST /api/threads/:id/messages`, `PUT /api/threads/:id/category`, `PUT /api/threads/voice-target`, `GET/POST/PATCH/DELETE /api/thread-categories`.
  - `POST /api/voice/dispatch`, `POST /api/voice/launch/:id/consume`.
- **Providers, automations & usage:**
  - `GET /api/providers`, `POST /api/providers/:id/reset`, `GET/PUT /api/automations/settings`.
  - `GET/PUT /api/usage/settings`, `GET /api/usage/(limits|history|activity|features|rates)`.
- **Change events:** `work.changed` (`scopes`: `todos | wishes | activity | threads`) goes out through `events.workChanged(scopes)` in `packages/backend/src/api/events.ts`, which merges a burst and sends one notice 100 ms after it settles. Sources: every activity-log append (`onLogAppended` in `core/activityLog.ts`, wired in `main.ts`), wish edits, snooze- or category-only to-do edits, sheet writes that change a file (`POST /api/todos/file`, `POST /api/chat-wishes/file`), every `routes.updated` (PUT /api/routes, triage or reassign creating a project), project add/remove/parent changes, and a started or unconfirmed thread once an index read begun after the start finishes (`onStarted` in `threads/service.ts`).
- **Limits & errors:** 1 MB body cap (`413 PAYLOAD_TOO_LARGE`); Zod failures return `400 VALIDATION_ERROR`; registry conflicts return `409 CONFLICT`.

## CLI & Cross-Repo Checklist
- **CLI (`packages/cli/src/main.ts`, `packages/cli/src/client.ts`):** `pa health | voice dispatch | voice launch | meetings sync | triage apply | lists tidy | work` over `pa.sock`. See [Agent access](../agent-work.md) for the scoped CLI and stdio MCP interface.
- **When adding/changing an endpoint:**
  1. Update `packages/shared/src/schemas.ts`, `packages/backend/src/api/server.ts`, `packages/backend/test/api.test.ts`, and `packages/shared/test/contracts.test.ts`.
  2. Wire the app side in `app/src/helpers/paThreadsIpc.js` (or `app/src/helpers/paMeetingFiling.js`), `app/preload.js`, and `app/src/types/electron.ts`.
- **Tests:** `TMPDIR=/tmp bun test packages/shared/test/contracts.test.ts packages/shared/test/lock.test.ts packages/backend/test/api.test.ts packages/cli/test/cli.test.ts`
