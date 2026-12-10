---
id: STT-4
title: Dictation panel redesign (centered, top controls, 5-line scroll)
status: in-progress (merged app 6d2c74168; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P0
repo: openwhispr-pa
---
## Request (user, 2026-12-03)
- Text 12 px (revised on 2026-12-03 from 14, then 10 px).
- Recording control is the `text-and-speech-input` pill (start/stop + waveform), top center, twice its normal width (256 px), as tall as the buttons (22 px). The PA logo goes from the dictation.
- Close and minimize top left, copy top right, at 22 px, with less space to the text.
- Same behavior and animations as the speech-input fields: the panel grows upwards as text arrives (like the search field grows downwards), at most 5 lines visible, then it scrolls.

## Done already
- Starts bottom-center on the cursor's screen and opens expanded at the press (`feature/dictation-centered-start`, merged `dec4a5a88`).

## Spec
- `LiveTranscriptPanel.tsx`: header = [X][−] · pill · [copy], all 22 px tall; footer removed; text 12 px, `max-height: 5 lines`, own scroll, stick to bottom.
- The pill moves from the footer dock (`voice-pill-position-live-transcript-bottom-center`, `dictation-panel.css` capsule clip) to a top-center dock; the bare pill before the panel opens keeps its look but without the logo-collapse beat.
- Window height follows the measured text (existing measure-then-reveal pipeline), anchored at its bottom edge so it grows upwards; `LIVE_TRANSCRIPT_SURFACE_LIMITS` max becomes header + 5 lines.
- Mockup: scratchpad `dictation-panel-mockup.html` of session 4aa77382.
