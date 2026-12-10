---
id: THR-5
title: To-dos tab — per-project to-do lists from the repos
status: done (v1, read-only)
priority: P1
repo: openwhispr-pa + PersonalAssistant
---
## Request (voice note 2026-12-01, from AST-5)
Show the to-do lists the meeting pipeline keeps per project/repo in their own tab next to T3 Code and Chat wishes. First step towards a Home that shows "what I said I'd do and haven't done".

## Scope
- Backend: read-only `GET /api/todos` beside `/api/chat-wishes`, reading each route's `todos_path` (default `.todos/README.md`); items keep their meeting source where the file records one (`pa:note` fences).
- App: Threads view tab "To-dos" (order: T3 Code · Chat wishes · To-dos · Timeline), per project, open first, done collapsed, link to source meeting; quiet empty/offline state.
- Later (not here): tick off with write-back, owner/due extraction, Home integration.

## Open
- HabermasMachine's real list is `local/.todos/`, not the default path — ask the user before touching `~/.config/personal-assistant/config.yaml`.

## Process
15 designs (static gallery, light/dark, real data) → Fable ranks → user approves → full send (no push, no app rebuild).

## Done (2026-12-02)
- Backend `GET /api/todos` (`packages/backend/src/todos/todos.ts`): each catalog project's `todos_path`, read with the pipeline's own task and fence rules; `pa:n<id>` markers give the source meeting's title and creation time. Missing files are left out; unreadable or oversized files are reported. Branch `feature/todos-tab`, merged `--no-ff` into local `full-t3/pa-app-rework` (19f85f84).
- App: Threads tab order T3 Code · Chat wishes · To-dos (Timeline from THR-6). The design follows Chat wishes: an All projects row plus one row per project, and Checklist or Board. Items fall into Earlier · Last week · Earlier this week · Yesterday · Today · Tomorrow · Later this week · Next week · Later · No date (empty buckets hidden). Each item is bucketed by the due day its text states (ISO date after by/on/until/before/due/target, or today/tomorrow/this week/next week relative to the meeting), otherwise by the day it was said. Inside a bucket: stated due days first, then the longest waiting. The source meeting (opens the note) and the date sit on the right, overdue reads "overdue since …", and done items are collapsed. i18n in 11 locales. Branch `feature/todos-tab`, merged into local `full-t3/pa-app-rework` (c7c297c39). Not pushed, not rebuilt.
- Review: two Opus rounds (6.5 → 8.5); Fable judged convergence after each.

## Follow-ups
- Switch `ChatWishesView` to the shared `usePaPolled` hook (deferred while THR-4 rewrote it).
- Optional: export one task regex from `executor.ts` for the writer and reader.
- HabermasMachine's real list (`local/.todos/`) still needs a `todos_path` decision from the user.
- Later: owner and due extraction written into the marker by the pipeline (this replaces the text heuristics), tick-off with write-back, Home integration.
