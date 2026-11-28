---
id: MTG-1
title: Note recording becomes the Meetings section
status: verified (staging 2026-11-28)
priority: P0
repo: openwhispr-pa
---
## Request
Notes and meeting recordings are currently hidden in settings or in a tab inside a tab. "Note recording" becomes **Meetings**, a main tab, where meetings are recorded, listed and opened.

## Draft acceptance
- Meetings is a top-level tab (see NAV-1): start/stop recording, list of past meetings, meeting detail with transcript, sections and summary.
- Existing notes from `transcriptions.db` appear there unchanged.

## Technical spec
- New top-level view `meetings` (NAV-1) rendering `MeetingsView`: list of notes (filter chips **Meetings** (default: meeting/upload note types) / **All notes**), search, newest first; detail with header (title, date, duration, speakers), **Sections** rail (MTG-2) and three same-level tabs: Summary (`enhanced_content`), Transcript (speaker-labelled), Notes (raw). Built from `PersonalNotesView`/`NoteEditor` parts; the inner `MeetingViewMode` switch is replaced by these tabs.
- Record button + live recording card (star bubble / live preview) at the top; the floating recording UI keeps working in other views.
- The view id `personal-notes` stays as an alias that opens `meetings` with **All notes**; `setActiveView` normalizes `personal-notes` -> `meetings` (All notes), and every `activeView === "personal-notes"` check (e.g. `ControlPanel.tsx` ~l.190, 1494) becomes `"meetings"`. Platform › Home stays the dictation history (`HistoryView`).
