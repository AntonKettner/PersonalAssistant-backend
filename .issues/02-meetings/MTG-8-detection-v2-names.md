---
id: MTG-8
status: implemented (staging 2026-11-29; live call detection not yet tried with a real call)
priority: P1
repo: openwhispr-pa
workstream: W5
supersedes: MTG-7
---

# MTG-8 — Smarter meeting detection, attendees and speaker names

Concept §8–§9 and `.chat-wishes.md` → "Meeting recognizer". Today it only shows a prompt card (nothing starts without a click). Triggers: any app using the mic ≥ 2 s (macOS helper), a calendar reminder 60 s before an event with attendees or a link. No app allowlist, no browser-tab check; after a prompt it stays quiet until the mic was idle 60 s. It ends a recording when the meeting app releases the mic, after 60 s of silence, when the app quits, or on the 15-min no-speech stop.

## Detection v2
- **Signal A — which app holds the mic.** `resources/macos-mic-listener.swift` already enumerates CoreAudio process objects and reads `kAudioProcessPropertyBundleID` but prints only `MIC_START <pid>`: emit `MIC_START <pid> <bundleId>` (and the stop counterpart), keep the CoreSpeech exclusion, and parse it in the detector. Match apps by bundle prefix / parent app so helper processes count (`com.google.Chrome.helper`, `com.microsoft.teams2.*`, Slack/Electron helpers); `com.apple.WebKit.GPU` is ambiguous (Safari or any WebKit app) → treat as "browser, unknown". Older macOS / missing bundle id → today's generic signal.
- **Signal B — a call window** (best effort): window titles via Accessibility with `AXUIElementSetMessagingTimeout`; native meeting apps first, browsers by their window titles (the active tab only). Denied AX or no title → "unknown", never "no call".
- **Signal C — a calendar event overlaps now** (± 10 min) from any connected calendar (Google, Microsoft, Apple Calendar).
- **Prompt rule:** an allowed meeting app holds the mic ≥ 5 s → prompt; a browser holding the mic → prompt only with a matching B title or an overlapping C event that has a call link; B + C without any mic use (lobby) → no prompt. **Dedupe:** one prompt per call key (app + C event id, else app + B title); a dismissed prompt stays dismissed for that key until the mic is released for 60 s.
- **App allowlist:** Settings → Meetings (into W1's `MeetingDetectionSettings` slot) lists the apps that may trigger detection (defaults: Teams, Zoom, Webex, Slack, FaceTime; browsers via the browser rule).
- **Prefill:** title from C's summary, else a cleaned B title ("Weekly | Microsoft Teams" → "Weekly"); attendees from C. A title from B is AI-sourced (MTG-6 may still improve it); a title from C is not.
- **Calendar context survives overruns:** a meeting running past its event's end keeps that event's title and attendees.
- **Auto stop (extends `meetingAutoEndController.js`, keeps its existing corroboration):** silence alone never ends a meeting while the meeting app still holds the mic (screen-share stretches). The mic-released path ends only after the app has released the mic **and** system audio has had no speech for ≥ 3 min (mute-tolerant), or the meeting app quit. Before stopping, show a **10 s countdown toast "Meeting seems over — Keep recording"**; only when it runs out call `stopRecording()`. Never drop audio.
- **Deferred:** automatic recording start (consent and false-trigger risk) → follow-up.
- Expose the detector's live call state to W4 as `isCallActive(): boolean | "unknown"` (main-process module `src/helpers/meetingCallState.js`).

## Attendees and speaker names
- After the meeting finalizes (not while draining), run the existing `inferSpeakerNames` (`src/services/subscriptionLlmApi.ts`, `speakerNames` scope, Full role) for **unconfirmed** speakers only. Validate the result against current speaker ids and the attendee candidates; allow abstention; never touch confirmed names, "You", or existing voice-match suggestions. Write into the transcript speaker-state `suggestedName`; suggestions show as chips; one click confirms.
- Calendars: Outlook through browser sign-in (Microsoft public client) or Apple Calendar; Google through browser sign-in with the user's own OAuth client.

## Acceptance
- Unit tests: helper-line parsing with bundle ids, bundle-prefix/helper matching, prompt rule table (native app, browser ± B/C, lobby, unknowns), dedupe, title cleaning, auto-stop with mute and screen-share cases and the pre-stop countdown, speaker-name validation (unknown ids, abstention, confirmed names untouched).
- In the running app: a Teams call (or a browser Meet tab) with mic use prompts once with the right title; ending the call shows the countdown and then stops.
