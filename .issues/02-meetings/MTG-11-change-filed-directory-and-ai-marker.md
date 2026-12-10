---
id: MTG-11
title: Change a recorded meeting's filed directory/project + AI auto-chosen marker
status: in-progress (merged app 83679e56c, backend 34f9d481; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: both (PersonalAssistant + openwhispr-pa)
---
## Request (voice note 2026-12-07)
"Is it currently in the planning to be able to change the directory of a meeting that was recorded? That would be very important. And also to mark whether the directory was chosen automatically or not, also with this little starry icon would be great."

## Context
- `MTG-8` shows where PA filed a meeting (`MeetingFilingChip.tsx` + Share dialog + list chip), but there is currently no way to move/reassign a meeting to a different project/directory once it has been filed.
- `MTG-6` uses a small AI sparkle/star icon next to AI-chosen meeting titles until the user edits the title. The same visual cue should indicate when a meeting's filed project/directory was chosen automatically by PA rather than explicitly by the user.

## Draft acceptance
- From a filed meeting (e.g. via `MeetingFilingChip` in the meeting header, and/or list context menu), the user can change the meeting's target project/directory (pick another existing project or create a new one).
- Changing the project moves/re-files the meeting cleanly into the new project and removes the old project's meeting files (reusing the ownership/cleanup path from `watcher.ts`), updating `note_sync_state` and notifying the UI live.
- Backend tracks directory/project selection provenance (e.g. `route_source: 'ai' | 'user'`) on `note_sync_state` and exposes it in the meeting DTOs (`GET /api/meetings`, `GET /api/meetings/:id`).
- Meetings whose directory was chosen automatically show the small starry/sparkle AI icon next to the project/directory label (accessible label e.g. "Directory chosen by AI"), matching `MTG-6`.
- Once the user explicitly picks/changes the directory (or confirms it via Inbox `Keep` / `Assign` / `Merge`), the provenance becomes `'user'` and the AI icon disappears.
- Blocked with a clear message while the meeting is still recording or actively being synthesized.
