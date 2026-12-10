---
id: THR-13
title: Activity loads slowly and uses its own flat project list
status: in-progress (merged app 38548f0d6, backend 08614270; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa + PersonalAssistant
---
## Request (voice note 2026-12-08)
Activity takes ages to load. It should have the same project list on the left as Wishes and To-dos and keep the same project selected (see THR-8).

## Today (`full-t3/pa-app-rework`)
- `ActivityLogView.tsx` shows nothing until `paActivityList({ limit: 100 })` answers, and also polls the full `paChatWishesList` just to name projects.
- Its sidebar is flat: no project tree, no nesting, no "Move under", own pinned "All projects" row and own selection.
- `ThreadsView.tsx` unmounts the tab on every switch, so each visit starts from an empty fetch (see THR-14).

## Draft acceptance
- Measure first: time `GET` activity in the backend (`activityApi.ts` / `activityIndex.ts`) vs. the app round trip and render; fix the slow part (index query, payload size, paging).
- Activity renders from the last known data at once and refreshes in the background; first page small (e.g. 30 groups) with "load more".
- Same tree sidebar component and rows as Wishes/To-dos (nesting, right-click menu from THR-7), shared selection from THR-8; selected project's activity filtered by project root.
