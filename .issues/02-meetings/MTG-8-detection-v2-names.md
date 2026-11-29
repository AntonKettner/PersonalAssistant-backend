---
id: MTG-8
status: draft
priority: P1
repo: openwhispr-pa
workstream: W5
supersedes: MTG-7
---

# MTG-8 — Smarter meeting detection, attendees and speaker names

Concept §8–§9. Today: (1) Teams/Zoom/Webex *running* (`meetingProcessDetector.js`), (2) *some* app holding the mic for ≥ ~2 s with a 5-min cooldown (`audioActivityDetector.js`), (3) a calendar event within 5 min (`meetingDetectionEngine.js`), which never fires without a connected calendar.

## Detection v2
- **Signal A — the meeting app itself holds the mic.** macOS 14.4+: CoreAudio process objects (`kAudioHardwarePropertyProcessObjectList`, `kAudioProcessPropertyIsRunningInput`, bundle id) in the existing native helper; map bundle ids of Teams (both), Zoom, Webex, Slack huddles, FaceTime, and browsers (Chrome, Safari, Arc, Edge, Firefox). Older macOS: fall back to today's generic mic signal.
- **Signal B — a call window.** Window titles via Accessibility (permission already used for paste) for the meeting apps and browser tabs whose title matches Teams web / Google Meet / Zoom web. Titles are read locally and only used for prefill.
- **Signal C — a calendar event overlaps now** (± 10 min) from Apple Calendar (EventKit; the Outlook account arrives via macOS Internet Accounts).
- **Prompt rule:** A for ≥ 5 s, or B and C together. A browser holding the mic counts only with a matching B title. Ignore Personal Assistant's own mic use, dictation, and an ignore list.
- **Prefill:** title from C's summary, else a cleaned B title ("Weekly | Microsoft Teams" → "Weekly"); attendees from C. Mark a prefilled title as AI-sourced only when it came from B (so MTG-6 may still improve it).
- **Optional auto-record:** per setting "Record calendar meetings with a call link automatically" (default off).
- **Auto stop:** when the app releases the mic for 60 s or the call window disappears, stop with a toast "Meeting ended — Keep recording" (10 s).

## Attendees and speaker names
- After the meeting, the Full role suggests a name per diarized speaker from attendees and how people address each other (reuse the existing `speakerNames` subscription scope and the transcript speaker-state "suggestedName" machinery). Suggestions show as chips; one click confirms; nothing is renamed without a click. "You" stays for the recorder's mic voice.
- Microsoft sign-in stays hidden without a client ID (done); Apple Calendar is the documented Outlook path.

## Acceptance
- Unit tests: rule table (A/B/C combos, browser rule, ignore list), title cleaning, auto-stop timer, suggestion parsing.
- In the running app: a Teams call (or a browser Meet tab) with mic use prompts once with the right title; ending the call stops the recording after the grace period.
