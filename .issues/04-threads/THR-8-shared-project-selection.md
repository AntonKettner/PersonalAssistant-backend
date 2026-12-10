---
id: THR-8
title: One project selection across Wishes and To-dos; no "All projects" row
status: in-progress (merged app 38548f0d6; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa
---
## Request (voice note 2026-12-08)
To-dos has an "All projects" row at the top. Instead: with no project selected, show all projects. Switching between Wishes and To-dos keeps the selected project.

## Today (`full-t3/pa-app-rework`)
- `TodosView.tsx` passes a `pinned` "All projects" row to `ChatWishesSidebar`; its selection is local state and resets on every tab switch.
- `ChatWishesView.tsx` always selects a project (falls back to the first) and has no all-projects view.
- `ActivityLogView.tsx` has its own pinned "All projects" row and selection.

## Draft acceptance
- No pinned "All projects" row anywhere. Clicking the selected project again deselects it; with nothing selected the list shows every project (title "All projects").
- Selection is shared by Wishes, To-dos and Activity (keyed by normalized project root), kept across tab switches and restarts. Activity uses the same tree sidebar as the other two (THR-13).
- Wishes gets an all-projects view: checklist shows each project's wishes under its name (editable, like sub-projects today); board shows all projects' cards.
- A project missing from one tab's list (e.g. no activity yet) shows that project with an empty state, not a silent fallback to all.
