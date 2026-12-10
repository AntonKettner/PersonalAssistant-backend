---
id: THR-6
title: Timeline tab — per-project timelines of done and still to do
status: in-progress
priority: P1
repo: openwhispr-pa + PersonalAssistant
---
## Request (voice note 2026-12-01, from AST-5)
Show each project's timeline (what has been done, what still needs to be done) in its own tab next to T3 Code and Chat wishes.

## Scope
- Backend: read-only `GET /api/timeline` beside `/api/chat-wishes`, reading each route's `timeline_path` (default `.meetings/timeline.md`) plus open to-dos as "still to do"; entries link to their meeting (`pa:note` fences).
- App: Threads view tab "Timeline" (order: T3 Code · Chat wishes · To-dos · Timeline), per project, done vs still to do on one line, newest first; quiet empty/offline state.
- Later (not here): tick off with write-back, owner/due extraction, Home integration.

## Process
15 designs (static gallery, light/dark, real data) → Fable ranks → user approves → full send (no push, no app rebuild).

## Progress
- 2026-12-01: gallery of 15 versions built (real tokens, real timeline/to-do data plus realistic filler), Fable ranked them (top: V1 quiet two-pane, V10 still open since yesterday, V2 river). Waiting for the user to pick. Gallery: `/private/tmp/claude-501/-Users-antonkettner--t3-worktrees-openwhispr-pa-feature-timeline-tab-e40688f24b86b26d/95ca25a3-1666-4231-bc8d-6e3e866bea10/scratchpad/timeline-gallery.html`. Branch `feature/timeline-tab` (openwhispr-pa worktree).
