---
id: MTG-3
title: Live preview, intermediate summaries and custom commands
status: verified (staging 2026-11-28)
priority: P1
repo: openwhispr-pa
---
## Request
For meetings the user can choose whether to see a live transcript preview, whether and how often the summary is updated during the meeting, and for custom commands (user-defined prompts) whether they run on intermediate results during the meeting or only on button press.

## Draft acceptance
- Settings: live preview on/off; summary updates off / per section / every N minutes; per custom command: "during meeting (per section)" or "on demand".
- Defaults follow New Media Sprachassistenten (per-section processing).

## Technical spec
- Settings (Meetings tab): `meetingLivePreview` (default off; on = realtime streaming in parallel for display only; off = star bubble), `meetingSummaryUpdates: "off" | "per_section" | "every_n_min"` (default `per_section`), `meetingSummaryEveryMin` (5–60).
- `actions.run_mode` (`'on_demand' | 'per_section'`, idempotent column, default `on_demand`); action editor shows it.
- **Material while recording**: a meeting-transcript selector returns committed segments from `meeting_section_jobs.transcript_json` (in section order) while the session is recording/draining and `notes.transcript` once finalized. `NoteEditor` (`hasMeetingTranscript`, `displaySegments`, `hasNoteMaterial`, `shouldOfferMeetingSummary`) and the action runner (`actionProcessingStore.ts`) use it; the `!isRecording` guards on summary and action chips are lifted for meeting notes.
- **Outputs**: intermediate summary = template over committed sections (previous summary + new section). `per_section` action outputs go to `meeting_section_outputs(id, section_id, action_id, output, created_at)` (`section_id` -> `meeting_sections.id`, one logical section across streams), shown per section — never into `enhanced_content` or the note chat.
- **Concurrency + edit safety**: summary generation is serialized per note; the write transaction checks the source revision it was computed from (a section retry bumps it and schedules a refresh of that section's outputs and the summary) and `enhanced_auto_hash` (idempotent column): it writes only if `enhanced_content` still equals the last auto-written value, else offers "New summary available — replace?". Manual runs update `enhanced_auto_hash`.
- Failures never block recording.
