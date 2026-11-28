---
id: MTG-7
title: "Outlook attendees and automatic speaker names"
status: draft
priority: P1
repo: openwhispr-pa
---
## Request
Integrate Outlook especially, so a meeting's attendees are recognized automatically, either from the ongoing Teams call or from the calendar context. After transcription, the diarized speakers are matched to people and given their names.

## What upstream already has (v1.12.2)
- Calendar sync for Google (OAuth), Microsoft/Outlook (Graph, PKCE public client, scope `Calendars.Read`, needs `MICROSOFT_CALENDAR_CLIENT_ID` at build) and Apple Calendar (EventKit `macos-calendar-listener`). Synced events have attendees (`eventAttendees.js`, `meetingAttendeePolicy.js`), and notes carry `calendar_event_id`.
- Teams/Zoom/Webex process detection and meeting notifications (`meetingDetection`).
- Speaker voice embeddings, profiles and mappings (`speaker_profiles`, `speaker_mappings`, `note_speaker_embeddings`), plus speaker status provisional/suggested/confirmed/locked (`speakerAssignmentPolicy.js`). An "Add attendees" button exists.

## Draft acceptance
- **Attendees:** when a meeting recording starts, from Record, a detected Teams call or a calendar reminder, the note links to the calendar event that overlaps now. When several overlap, prefer the one whose join link or title matches the detected Teams window; if it's still ambiguous, ask in a one-tap chooser. The event's attendees fill the note's attendee list. With no calendar connected, nothing changes.
- **Speaker names:** after each transcribed section (sections mode) and at finalization, every diarized speaker gets a *suggested* name from:
  1. voice match against saved speaker profiles above the existing threshold;
  2. else context from the LLM: the transcript plus the attendee list ("Thanks, Anna", self-introductions), only when there is evidence;
  3. else unchanged ("Speaker N").
  The mic speaker in a mono session is "You" (the user's own profile).
- Suggestions show as names with a "suggested" marker; one click confirms (it becomes a speaker profile and voice sample) or corrects them. Confirmed or locked names are never overwritten.
- PA receives names only once they're confirmed, or as suggested with a flag, so routing can use attendees as hints (README "Deferred: participants as routing hints").
- Stereo dual-mic sessions: `mic-L`/`mic-R` map to the two in-room speakers the same way.

## Open points
- **Outlook auth for the fork:** (a) recommended zero-setup path: an Outlook/Exchange account added in macOS Internet Accounts syncs into Apple Calendar, and the existing EventKit path already reads its attendees; (b) register our own Microsoft Entra app (free, user-owned), set `MICROSOFT_CALENDAR_CLIENT_ID` in the local build, and use the upstream Graph flow. OpenWhispr's own client ID is not reused.
- Live Teams roster (who's in the call right now) isn't available without Graph `OnlineMeetings`/Teams permissions; v1 uses the calendar invite list.
- Privacy: voice profiles stay local; the LLM name inference uses the user's selected LLM (LLM-1), never a cloud default without consent.
