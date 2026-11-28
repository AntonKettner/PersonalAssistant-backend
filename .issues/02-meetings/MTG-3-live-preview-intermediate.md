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
- Settings (Meetings tab): `meetingLivePreview: boolean` (default off; on = run realtime streaming alongside sections for live text, final text still comes from section transcription; off = star bubble only), `meetingSummaryUpdates: "off" | "per_section" | "every_n_min"` (default `per_section`), `meetingSummaryEveryMin` (5–60).
- Actions get a run mode: `ALTER TABLE actions ADD COLUMN run_mode TEXT NOT NULL DEFAULT 'on_demand'` (`'on_demand' | 'per_section'`). Action editor shows the choice; built-ins stay on_demand except the summary template behavior above.
- Intermediate run: after each committed section (or timer), run the selected template over the transcript so far (incremental prompt: previous summary + new section) and each `per_section` action over the new section; results stored on `meeting_sections.summary` and the note (`enhanced_content` updated, revision-safe via existing note revision logic). Failures never block recording.
- Button presses ("Update summary now", action chips) keep working during recording.
