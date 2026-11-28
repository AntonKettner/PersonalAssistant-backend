---
id: THR-2
title: T3-style threads view with per-project categories
status: verified (staging 2026-11-28)
priority: P1
repo: openwhispr-pa + PersonalAssistant
---
## Request
Threads look like T3 Code's threads (projects with sorted thread lists). Difference: the threads of a project can be sorted into user-defined categories for a better overview.

## Draft acceptance
- Threads tab: projects -> categories -> threads, sorted by recency; drag or menu to move a thread between categories; create/rename categories.
- Thread view shows the conversation and status like T3 Code.

## Technical spec
- PA API: `GET /api/threads` (index: bound project -> threads with status, title, updatedAt, pinned), `GET /api/threads/:id` (`thread show`: messages; status from `status` + `pendingRequestCount`; unknown -> `idle`), `POST /api/threads/:id/messages`, `POST /api/threads`, categories `GET/POST/PATCH/DELETE /api/thread-categories`, `PUT /api/threads/:id/category` (rejects a category of another project). PA `state.db`: `thread_categories(id, project_id, name, sort_order)`, `thread_category_assignments(thread_id, category_id, project_id)`; unassigned -> "Uncategorized".
- App `ThreadsView`: project folders -> category groups -> thread rows (status pill, relative time), sort updated/created, drag-and-drop + context menu to move, create/rename/delete category; right pane: messages + composer + "Open in T3 Code" (thread `link`). Pure grouping/sorting helpers ported from T3 Code `Sidebar.logic.ts` with MIT notice; no T3 names/logos/trade dress.
- Main process calls PA over `pa.sock` (shared client with `paCommandBridge.js`), exposed via IPC.
