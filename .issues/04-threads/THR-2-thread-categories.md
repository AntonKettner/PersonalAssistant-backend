---
id: THR-2
title: T3-style threads view with per-project categories
status: specced
priority: P1
repo: openwhispr-pa + PersonalAssistant
---
## Request
Threads look like T3 Code's threads (projects with sorted thread lists). Difference: the threads of a project can be sorted into user-defined categories for a better overview.

## Draft acceptance
- Threads tab: projects -> categories -> threads, sorted by recency; drag or menu to move a thread between categories; create/rename categories.
- Thread view shows the conversation and status like T3 Code.

## Technical spec
- PA API: `GET /api/threads` (projects -> threads with status, title, updatedAt, latest message preview; cached 5 s), `GET /api/threads/:id` (messages), `POST /api/threads/:id/messages`, `POST /api/threads` (new), categories CRUD `GET/POST/PATCH/DELETE /api/thread-categories` and `PUT /api/threads/:id/category`. Categories live in PA `state.db` table `thread_categories(id, project_id, name, sort_order)` + `thread_category_assignments(thread_id, category_id)`; unknown threads fall into "Uncategorized".
- App `ThreadsView`: sidebar like T3 Code (project folders -> category groups -> thread rows with status pill: working / needs input / approval / failed / ready, relative time), sort by updated/created, drag-and-drop between categories plus a context menu, create/rename/delete category; right pane: message list + composer (send via PA) + "Open in T3 Code". Pure grouping/sorting/status helpers ported from T3 Code `Sidebar.logic.ts` with MIT notice (no T3 names/logos/trade dress).
- Main process talks to PA over `pa.sock` (same client as `paCommandBridge.js`), exposed via IPC.
