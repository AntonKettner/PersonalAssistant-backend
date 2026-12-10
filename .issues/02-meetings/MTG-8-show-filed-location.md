---
id: MTG-8
title: Meetings show where PA filed them (project, path, sync status)
status: in-progress (merged app 9ca54b325, backend 4ff9b9ca; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa (+ PersonalAssistant API if needed)
---
## Request (voice note 2026-12-01)
Meeting 54 "Habermas-Maschine Besprechung" was filed by PA into `~/Privat/HabermasMachine/habermas_machine/.meetings/openwhispr-54.md`, but the app still only shows "Meetings" (the app's own folder) as where it's saved. The front end must show where it was actually sorted.

## Findings
- App: nothing reads PA's routing (`git grep routedProject|noteOutputPath` in openwhispr-pa: no hits).
- PA: local API already returns per-meeting sync rows (`packages/backend/src/api/server.ts` ~119-125: `status`, `routedProjectId`, `noteOutputPath`, `attempts`, `lastError`). `routed_root` (discovered projects, e.g. `habermas_machine`) is not in `MEETING_COLUMNS`, and the summary read (~169) resolves only config routes — check that discovered-project meetings work.
- PA emits events (`notify`) on sync changes; use them for live updates instead of polling where possible.

## Draft acceptance
- Meeting view and Share dialog show the filed location: project name + path (relative to ~), with Open in Finder / Copy path / open project in T3 Threads; "Copy file location" copies the PA file when one exists.
- Status before filing: "Waiting to sort" (with reason: still recording, too short < min_words, waiting quiet window), "Sorting…", "In Inbox (needs choice)" with triage actions, "Failed: <reason>" with Retry (calls `meetings sync --note-id`).
- Meetings list shows a small project chip per filed meeting.
- Updates live when PA files a meeting; works when PA isn't running (shows nothing / "PA offline", no errors).

## Implementation (2026-12-01)
- Backend (`feature/meeting-filed-location`, merged 4ff9b9ca): meeting DTOs carry `projectName` and `projectRoot` (`routed_root`, else the route's root for older rows); the summary read resolves under the filed root, so discovered projects that left the catalog still work; `GET /api/meetings/:id` adds `waiting` (`sorting`, `recording`, `too_short`, `quiet_window`, `retry_scheduled`, `paused`, `queued`); SSE `meeting.updated { noteId, status, sorting }` on status changes.
- App (`feature/meeting-filed-location`, merged 9ca54b325): main bridge `paMeetingFiling.js` (list paged, detail, retry, reveal/open/copy with the real path confined under the project root) and SSE follower `paEventsBridge.js`; store `paMeetingSyncStore.ts`; note-header chip `MeetingFilingChip.tsx` (project + `~/…` path with Show in Finder / Open file / Copy path / Open project in Threads, or Waiting to sort + reason / Sorting… / In Inbox / Sorting off / Sorting failed with Sort now or Retry; hidden while this meeting records); Share dialog filed location (Reveal); Copy file location prefers PA's file; meetings list shows the project. Nothing shows while PA is offline.
- Inbox triage stays in the existing Inbox above the meetings list (the chip points there).
- Open project in Threads opens the project's newest thread; a project without threads opens the Threads view unfocused.
- The list labels the 1,000 most recent PA meetings; older ones show their project once opened.
- Needs a rebuilt backend: an older backend gives the list chips but no path, waiting reasons or live `meeting.updated` updates.
- Verified by typecheck, lint and tests only (no build or install yet): backend 200 tests, app focused suites plus full suite (one failure in `fieldDirectionPolicy.test.js` on `insights/TimeRangeControl.tsx`, not touched by this change).
