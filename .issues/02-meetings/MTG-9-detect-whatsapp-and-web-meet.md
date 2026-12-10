---
id: MTG-9
title: Meeting detection recognizes WhatsApp calls and Google Meet in the browser
status: in-progress (WIP 5e75cb742 on openwhispr-pa feature/detect-whatsapp-web-meet; review rounds 2+ and merge pending; WhatsApp waits on live call titles)
priority: P1
repo: openwhispr-pa
---
## Request (voice note 2026-12-01)
"The Personal Assistant currently doesn't recognize WhatsApp calls or Google Meet calls via just the web. Can this be fixed easily?"

## Findings (detection v2: `src/helpers/meetingAppCatalog.js`, `meetingCallRules.js`, `meetingCallDetector.js`)
- **WhatsApp**: not in `MEETING_APPS` at all (desktop bundle `net.whatsapp.WhatsApp`, older `desktop.WhatsApp`), and WhatsApp Web isn't in `WEB_MEETINGS`. A mic holder that's neither a known meeting app nor a browser is never eligible -> no prompt. Caveat: WhatsApp also holds the mic for voice messages, so a call needs a call signal (call window title / call window present), not mic alone.
- **Google Meet (web)**: a browser holding the mic prompts only when the **focused** window's active tab title matches `WEB_MEETINGS` (`Meet - …` / `… - Google Meet`) or a calendar event with a join URL overlaps. Likely misses: Meet tab not the active tab (another tab or window focused), Accessibility not granted (window titles `unknown` -> `browser-unknown`), Chrome window titles with extra suffixes (profile name, "Camera and microphone recording"), localized titles. Needs reproduction with debug logs (current app has no recent debug log; enable debug logging).

## Draft acceptance
- WhatsApp desktop audio/video calls prompt (ignoring voice messages); WhatsApp Web calls in a browser prompt too if they can be told apart reliably — otherwise documented as not supported.
- Google Meet in Chrome/Arc/Safari/Edge prompts during a call even when the Meet tab isn't the active tab or another window is focused (e.g. scan all browser windows' titles / tab titles via the helper), with Chrome profile/recording suffixes and German UI titles handled.
- Missing Accessibility permission is surfaced (settings hint) instead of silently not detecting.
- Rule-table tests (`meetingCallRules`) for each new case incl. voice-message negative case; new apps appear in Settings → meeting detection app list.

## Progress (2026-12-02)
- Browser Meet: done on branch `feature/detect-whatsapp-web-meet` (WIP 5e75cb742, not merged). The rules scan every browser window title and, via the helper's new `tabs` field (AXTabButton labels, never page content), background tabs. They strip Chrome's profile, recording, memory, pinned and tab-group suffixes (en and de, strings from Chrome's locale.pak). A browser's microphone-marked tab wins over idle Meet tabs, and a camera-only lobby doesn't count. Settings → Browsers shows a hint with a prompt when full Accessibility is missing (an app-picker paste grant doesn't count). Tests in `meetingCallRules.test.js`.
- Verified live: the helper reads Chrome's background tab labels (~0.4 s); WhatsApp's main window title is `\u200eWhatsApp` and has "Start voice/video call with …" buttons. No call-window title captured yet.
- WhatsApp: not started. Needs real titles during a call and a voice-message recording (`--window-titles` while calling). The user will provide them later.
- Review: Sol round 1 fixed (camera-only lobby, paste-only Accessibility, per-browser recording filter, tab-group suffix, profile named like a state). Opus/Fable rounds and the merge into `full-t3/pa-app-rework` are pending, because the Claude usage limits couldn't be read.
- The swift helper change reaches the app only with the next build (`compile:native`).
