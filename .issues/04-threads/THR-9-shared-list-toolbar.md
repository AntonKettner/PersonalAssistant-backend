---
id: THR-9
title: Wishes and To-dos share one toolbar — Threads/Meetings toggles, Checklist/Board
status: in-progress (merged app 38548f0d6; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa
---
## Request (voice note 2026-12-08)
Wishes and To-dos should have the same controls: Threads, Meetings, Checklist, Board. To-dos only has Checklist/Board today. No "Both" option: Threads and Meetings are toggles that can each be switched on or off.

## Today (`full-t3/pa-app-rework`)
- `ChatWishesView.tsx`: a `Segmented` with Both / Threads / Meetings plus Checklist / Board.
- `TodosView.tsx`: hand-built Checklist / Board pills, no source filter, own `paTodosView` storage key.

## Draft acceptance
- One shared toolbar component in both tabs: title, **Threads** and **Meetings** toggle chips, **Checklist / Board** switch.
- Toggles: none picked (or both) = everything; one picked = only that source. Choice and view shared by both tabs and remembered.
- To-dos source: a to-do with a meeting marker (`n=` noteId) is a meeting to-do, everything else (thread extraction, added by hand) counts as thread.
- The T/M badges on rows show only when both sources are visible, as in Wishes today.
