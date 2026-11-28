---
id: MTG-3
title: Live preview, intermediate summaries and custom commands
status: specced
priority: P1
repo: openwhispr-pa
---
## Request
For meetings the user can choose whether to see a live transcript preview, whether and how often the summary is updated during the meeting, and for custom commands (user-defined prompts) whether they run on intermediate results during the meeting or only on button press.

## Draft acceptance
- Settings: live preview on/off; summary updates off / per section / every N minutes; per custom command: "during meeting (per section)" or "on demand".
- Defaults follow New Media Sprachassistenten (per-section processing).

## Technical spec
- Settings (Meetings tab): `meetingLivePreview` (default off; on = realtime streaming runs in parallel only for display, final text still from sections; off = star bubble), `meetingSummaryUpdates: "off" | "per_section" | "every_n_min"` (default `per_section`), `meetingSummaryEveryMin` (5–60).
- Actions get a run mode via idempotent migration: `actions.run_mode TEXT NOT NULL DEFAULT 'on_demand'` (`'on_demand' | 'per_section'`); action editor shows it.
- **During recording** the `!isRecording` guards on summary generation and action chips (`NoteEditor.tsx` ~l.518, ~l.1019) are lifted for meeting notes; "Update summary now" works mid-meeting.
- **Outputs**: intermediate summary = template over committed sections (previous summary + new section). `per_section` action outputs go to new table `meeting_section_outputs(id, section_id, action_id, output, created_at)` and are shown per section — never into `enhanced_content` or the note chat.
- **Edit safety**: automatic summary writes set `notes.enhanced_content` only if it still equals the last auto-written value (stored hash `enhanced_auto_hash`, idempotent column); if the user edited the summary, the update is offered as "New summary available — replace?" instead of overwriting.
- Failures never block recording.
