---
id: MTG-8
status: draft
priority: P1
repo: openwhispr-pa
workstream: W5
supersedes: MTG-7
---

# MTG-8 — Smarter meeting detection, attendees and speaker names

Concept §8–§9 and `.chat-wishes.md` → "Meeting recognizer". Today it only shows a prompt card (nothing starts without a click). Triggers: any app using the mic ≥ 2 s (macOS helper), a calendar reminder 60 s before an event with attendees or a link. No app allowlist, no browser-tab check; after a prompt it stays quiet until the mic was idle 60 s. It ends a recording when the meeting app releases the mic, after 60 s of silence, when the app quits, or on the 15-min no-speech stop.

## Detection v2
- **Signal A — the meeting app itself holds the mic.** macOS 14.4+: CoreAudio process objects (`kAudioHardwarePropertyProcessObjectList`, `kAudioProcessPropertyIsRunningInput`, bundle id) in the existing native helper; map bundle ids of Teams (both), Zoom, Webex, Slack huddles, FaceTime, and browsers (Chrome, Safari, Arc, Edge, Firefox). Older macOS: fall back to today's generic mic signal.
- **Signal B — a call window.** Window titles via Accessibility (permission already used for paste) for the meeting apps and browser tabs whose title matches Teams web / Google Meet / Zoom web. Titles are read locally and only used for prefill.
- **Signal C — a calendar event overlaps now** (± 10 min) from any connected calendar (Google, Microsoft, Apple Calendar).
- **Prompt rule:** A for ≥ 5 s, or B and C together. A browser holding the mic counts only with a matching B title. Ignore Personal Assistant's own mic use, dictation, and an ignore list.
- **Prefill:** title from C's summary, else a cleaned B title ("Weekly | Microsoft Teams" → "Weekly"); attendees from C. Mark a prefilled title as AI-sourced only when it came from B (so MTG-6 may still improve it).
- **App allowlist:** Settings → Meetings lists the apps that may trigger detection (defaults: the meeting apps above; browsers only with a matching tab title).
- **Optional auto-record:** per setting "Start recording automatically for allowed meeting apps" (default off); calendar events with a call link can be included.
- **Auto stop:** keep today's stop reasons, but **don't stop during silent screen-share stretches** while the meeting app still holds the mic or the call window is still open (silence alone is not an end while A or B is true); stop with a toast "Meeting ended — Keep recording" (10 s).
- **Calendar context survives overruns:** a meeting that runs past its event's end keeps the event's title and attendees.

## Attendees and speaker names
- After the meeting, the Full role suggests a name per diarized speaker from attendees and how people address each other (reuse the existing `speakerNames` subscription scope and the transcript speaker-state "suggestedName" machinery). Suggestions show as chips; one click confirms; nothing is renamed without a click. "You" stays for the recorder's mic voice.
- Calendars: Outlook through browser sign-in (Microsoft public client, no app registration) or Apple Calendar; Google through browser sign-in with the user's own OAuth client (guided dialog). Signal C reads whichever calendars are connected.

## Acceptance
- Unit tests: rule table (A/B/C combos, browser rule, ignore list), title cleaning, auto-stop timer, suggestion parsing.
- In the running app: a Teams call (or a browser Meet tab) with mic use prompts once with the right title; ending the call stops the recording after the grace period.
