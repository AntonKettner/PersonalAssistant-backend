---
id: MTG-1
title: Note recording becomes the Meetings section
status: specced
priority: P0
repo: openwhispr-pa
---
## Request
Notes and meeting recordings are currently hidden in settings or in a tab inside a tab. "Note recording" becomes **Meetings**, a main tab, where meetings are recorded, listed and opened.

## Draft acceptance
- Meetings is a top-level tab (see NAV-1): start/stop recording, list of past meetings, meeting detail with transcript, sections and summary.
- Existing notes from `transcriptions.db` appear there unchanged.

## Technical spec
- New top-level view `meetings` (NAV-1) rendering a `MeetingsView`: left list of meeting notes (`notes` where `note_type` is meeting/upload, newest first, search), right detail. Built from `PersonalNotesView`/`NoteEditor` parts, not a rewrite: the detail shows header (title, date, duration, speakers), a **Sections** rail (MTG-2), and three panes as tabs on one level: Summary (`enhanced_content`), Transcript (speaker-labelled), Notes (raw). The inner `MeetingViewMode` switch is replaced by this.
- Record button + live recording card (star bubble / live preview, MTG-2/3) at the top of the view; the recording overlay keeps working when another view is active.
- "Personal notes" non-meeting notes stay reachable under Platform › Home or a filter in Meetings ("All notes"); no data migration.
