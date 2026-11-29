---
id: AST-2
status: verified (staging 2026-11-29; wake word experimental, English pronunciation only)
priority: P0 (stage 1) · P1 (stage 2)
repo: openwhispr-pa
workstream: W4
---

# AST-2 — Assistant activation, talk-back, status overlay; stage 2: camera presence and wake word "Axel"

Concept §3 + user decisions: spoken answers are a setting with default **Clever**; the wake word is **"Axel"**. The council (3/3) advised cutting camera and wake word from v1; the user chose both explicitly, so they ship as **stage 2, opt-in**, after stage 1 works, with measurements reported.

## Stage 1
### Activation
1. **Assistant hotkey** (new, separate from dictation, in Settings → General → Hotkeys): opens the floating panel with the mic listening. Reuse `src/helpers/agentWindowManager.js` (`?agent=true`), re-pointed at AST-1's contract (`assistant-ask`, `onAssistantEvent`, `assistant-cancel`). On macOS the panel must take keyboard focus when opened by the hotkey (today it uses `showInactive()` and a no-op focus).
2. **Dictation prefix:** intercept in Electron where finished dictations are routed (`src/helpers/dictationRouting.js`, which already has `detectAgentName`; replace that, don't add a third trigger), **not** in the PA backend. Accept `Assistant` or `Hey Axel` (also "Hey Axl", "Hey Achsel") followed by `,` `:` `.` or `!` and a non-empty remainder. Send the remainder with `source: "dictation"`, `spoken: true`; show an undo toast "Sent to the assistant · Paste instead" that pastes the original text. On any failure, paste the original text. Document how the existing `voiceAgent` / `paCommand` hotkeys relate (keep `paCommand` for direct thread commands; the assistant hotkey replaces `voiceAgent`).
### Output
- Setting **Spoken answers**: Clever (default) · Always · Never; voice and rate pickers.
- **Call veto (all modes):** never speak while a meeting/call app holds the mic; then overlay only. Call state comes from W5's detector through an injected `isCallActive(): boolean | "unknown"`; "unknown" → overlay only.
- **Clever (stage 1):** speak only if the request was spoken **and** `powerMonitor.getSystemIdleTime()` ≥ 15 s **and** no call; otherwise overlay only. Long answers: speak the first 1–2 sentences, then "details are on screen".
- **TTS:** macOS speech (`say` / AVSpeechSynthesizer), voice by answer language; while speaking, register a temporary global `Esc` shortcut (and the assistant hotkey) to stop.
- **Overlay (top-right):** its own small window — a non-activating, transparent, always-on-top panel separate from the agent pill; click-through except its buttons; shows live `step`s, then the short answer; auto-hides after ~8 s; click → `assistant-open-session`. Shown for every request not started in Home.
### Thread-finished ping
- When a thread started from voice or the assistant finishes (PA backend thread status, as the Threads strip already reads it), play a short ping and deliver the result by the same output rule.

## Stage 2 (opt-in, after stage 1 is committed)
- **Camera presence** (Settings button "Use the camera to tell if you're looking", off until clicked; the click requests camera access): add `NSCameraUsageDescription` (electron-builder `extendInfo`) and the `com.apple.security.device.camera` entitlement. In Clever, when idle ≥ 15 s and an answer is about to be spoken, take one frame in a hidden window (`enableBlinkFeatures: "ShapeDetection"`, `FaceDetector` with landmarks; if unavailable, a small ONNX face model on the existing onnxruntime); a frontal face with both eyes → present → overlay only. Release the camera immediately. Denied or failed → stage-1 rule.
- **Wake word "Axel"** (Settings toggle, default off; explain that the mic stays open and the mic indicator shows): reuse the already-downloaded sherpa-onnx `-no-tts` release binaries (`scripts/download-sherpa-onnx.js`) — the keyword-spotter executable in its own process, no new Node native module, no second onnxruntime in the main process. Keywords "AXEL" and "HEY AXEL" (setting "Require 'Hey'", default on to limit false accepts). After a hit: capture until a VAD pause, transcribe with the dictation STT, send with `source: "wakeword"`, `spoken: true`. Release the mic while a meeting records, dictation runs or the assistant speaks; coordinate capture with the existing capture host. Pre-trigger audio stays in memory only. Report a measured false-accept count over ≥ 30 min of normal speech/media and CPU use; if unusable, leave it disabled and say so.

## Acceptance
- Unit tests: prefix detection (de/en, punctuation, empty remainder, undo/paste fallback), Clever/Always/Never × call state table, overlay state machine, thread-finished ping trigger; stage 2: camera decision with fakes, wake-word gating (suppressed during meeting/dictation/speaking).
- In the running app: hotkey panel answers; a spoken request while idle is spoken back; the same while typing shows only the overlay.
