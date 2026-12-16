# PersonalAssistant (`backend/`)

Local control plane for the Personal Assistant: a Bun daemon (`pa-backend`) serving HTTP over `pa.sock`, the `pa` CLI, and a small Swift helper. The Electron UI lives in the sibling `app/` repo, which supervises this daemon.

## Engineering Rules

- **Stack:** TypeScript + Bun (`bun`) workspaces `packages/shared`, `packages/backend`, `packages/cli`, plus native Swift (`packages/native/macos-helper.swift`). Never use `npm` or `yarn`.
- **Strict Typing:** Never use `any`. Use `unknown` with Zod schemas or explicit type guards.
- **Code Style:** Keep solutions concise and straightforward. Comments must never span more than one line.
- **Privacy & Repo Hygiene:** Keep this repository completely free of real personal names, private project paths, meeting transcripts, API keys, or secrets. Runtime config lives in `~/.config/personal-assistant/`, encrypted secrets live in Electron `safeStorage` (`secrets.enc`), and state lives in `~/.local/state/personal-assistant/`.
- **Git Commits:** Never include `Co-Authored-By:` or AI attribution trailers in commit messages. Never commit `dist/` artifacts.
- **Worktree Trap:** In a fresh `git worktree add` checkout run `bun install --frozen-lockfile`; a symlinked `node_modules` breaks `tsc -b` workspace links.
- **Overnight Context:** Record completed milestones, council scores, and decisions in `docs/BUILD_CONTEXT.md`.
- **Verification:** Run `bun run typecheck && TMPDIR=/tmp bun run test && bun run context:check` after edits before committing (`TMPDIR=/tmp` keeps Unix socket paths under macOS's 104-byte limit; `bun run test` runs files in parallel, ~40 s). While iterating, run `TMPDIR=/tmp bun run test:fast` (~6 s, skips the spawn-heavy integration files) or the files you touched.

## Entry-Point Index

| Subsystem / Flow | Entry Points | Tests | Context Card |
| --- | --- | --- | --- |
| Daemon boot & lock | `packages/backend/src/main.ts`, `packages/shared/src/lock.ts`, `packages/backend/src/core/settings.ts` | `packages/shared/test/lock.test.ts` | `docs/context/http-api-contracts.md` |
| Local HTTP API & SSE | `packages/backend/src/api/server.ts`, `packages/backend/src/api/events.ts`, `packages/shared/src/schemas.ts` | `packages/backend/test/api.test.ts` | `docs/context/http-api-contracts.md` |
| Shared DTOs & SQLite DDL | `packages/shared/src/schemas.ts`, `packages/shared/src/sql.ts`, `packages/backend/src/core/state.ts` | `packages/shared/test/contracts.test.ts` | `docs/context/http-api-contracts.md` |
| Path confinement & Git safety | `packages/shared/src/paths.ts`, `packages/backend/src/core/safety.ts`, `packages/shared/src/env.ts` | `packages/backend/test/backend.test.ts` | `docs/context/http-api-contracts.md` |
| Project registry & nesting | `packages/backend/src/core/registry.ts`, `packages/backend/src/core/fileMap.ts`, `packages/backend/src/core/parentSuggestions.ts` | `packages/backend/test/registry.test.ts`, `packages/backend/test/projectTree.test.ts`, `packages/backend/test/parentSuggestions.test.ts` | `docs/context/wishes-todos-writer.md` |
| Markers, parser & adoption | `packages/backend/src/core/markers.ts`, `packages/backend/src/todos/parser.ts`, `packages/backend/src/todos/adopt.ts` | `packages/backend/test/parserAdoption.test.ts`, `packages/backend/test/todoMarkdown.property.test.ts` | `docs/context/wishes-todos-writer.md` |
| Single writer & activity log | `packages/backend/src/core/writer.ts`, `packages/backend/src/core/projectLock.ts`, `packages/backend/src/core/activityLog.ts` | `packages/backend/test/writerLog.test.ts` | `docs/context/wishes-todos-writer.md` |
| Activity API & undo (C6) | `packages/backend/src/core/activityApi.ts`, `packages/backend/src/core/activityIndex.ts` | `packages/backend/test/activityApi.test.ts` | `docs/context/wishes-todos-writer.md` |
| Wishes & thread extraction (C4) | `packages/backend/src/automations/chatWishes.ts`, `packages/backend/src/core/extractThreads.ts`, `packages/backend/src/core/inbox.ts` | `packages/backend/test/threadsExtraction.test.ts`, `packages/backend/test/chatWishes.test.ts` | `docs/context/wishes-todos-writer.md` |
| Item text rules & list cleanup | `packages/backend/src/core/itemText.ts`, `packages/backend/src/core/tidyList.ts` | `packages/backend/test/itemText.test.ts`, `packages/backend/test/tidyList.test.ts`, `packages/backend/test/listText.property.test.ts` | `docs/context/wishes-todos-writer.md` |
| Wishes markdown & inline edit | `packages/backend/src/automations/wishesMarkdown.ts`, `packages/backend/src/automations/wishesEdit.ts`, `packages/backend/src/automations/wishesAdopt.ts` | `packages/backend/test/wishesMarkdown.test.ts` | `docs/context/wishes-todos-writer.md` |
| To-Dos read & inline edit | `packages/backend/src/todos/todos.ts`, `packages/backend/src/todos/todosEdit.ts`, `packages/shared/src/todos.ts` | `packages/backend/test/todos.test.ts`, `packages/backend/test/todosEdit.test.ts` | `docs/context/wishes-todos-writer.md` |
| OpenWhispr ingest & watcher | `packages/backend/src/ingest/openwhispr/db.ts`, `packages/backend/src/ingest/openwhispr/watcher.ts`, `packages/backend/src/ingest/openwhispr/executor.ts` | `packages/backend/test/meetingsExtraction.test.ts` | `docs/context/meetings-ingest.md` |
| Meeting extraction (C5) & triage | `packages/backend/src/core/extractMeetings.ts`, `packages/backend/src/core/triage.ts`, `packages/backend/src/core/router.ts` | `packages/backend/test/meetingsExtraction.test.ts`, `packages/backend/test/routing.test.ts` | `docs/context/meetings-ingest.md` |
| Providers & CLI PATH runner | `packages/backend/src/core/providers.ts`, `packages/backend/src/core/secrets.ts` | `packages/backend/test/backend.test.ts` | `docs/context/providers-threads-usage-testing.md` |
| T3 threads & voice dispatch | `packages/backend/src/threads/service.ts`, `packages/backend/src/threads/t3.ts`, `packages/backend/src/voice/dispatch.ts` | `packages/backend/test/threads.test.ts`, `packages/backend/test/voice.test.ts` | `docs/context/providers-threads-usage-testing.md` |
| Usage limits, history & pricing | `packages/backend/src/usage/limits.ts`, `packages/backend/src/usage/history.ts`, `packages/backend/src/usage/features.ts` | `packages/backend/test/usage.test.ts` | `docs/context/providers-threads-usage-testing.md` |
| `pa` CLI & macOS helper | `packages/cli/src/main.ts`, `packages/cli/src/client.ts`, `packages/native/macos-helper.swift` | `packages/cli/test/cli.test.ts` | `docs/context/http-api-contracts.md` |

## On-Demand Context Cards (Load Lazily)

- Read `docs/context/wishes-todos-writer.md` before touching registry, `.personal-assistant/` file maps, markers, parser/adoption, writer, activity log/undo, wishes, or to-dos.
- Read `docs/context/meetings-ingest.md` before touching OpenWhispr SQLite ingest, meeting watcher/executor, C5 meeting extraction, routing, or triage.
- Read `docs/context/http-api-contracts.md` before adding/changing HTTP endpoints, Zod DTOs, SQLite migrations, SSE events, or `pa` CLI commands.
- Read `docs/context/providers-threads-usage-testing.md` before touching provider CLI spawning, T3 threads, voice dispatch, usage/insights, or running tests.
- Cards hold routing only (paths, contracts, traps) within budget (cards ≤80 lines and ≤10 KiB, references ≤24 KiB; `bun run context:check` enforces it). Behavior detail lives in `docs/reference/list-items.md`; agent CLI/MCP access in `docs/agent-work.md`.
- Reference config templates in `config/*.example.yaml`; `docs/BUILD_CONTEXT.md` holds milestone history (C0–C6, Slices 6–7). `specs/` are early design specs (note: Downloads ingest in `specs/04-ingest-downloads.md` was never built).
