---
id: AST-2
status: draft
priority: P0
repo: openwhispr-pa
workstream: W4
---

# AST-2 — Assistant activation, wake word "Axel", talk-back and the status overlay

Concept §3 "Ways to start it" + user decisions: spoken answers are a setting with default **Clever**; the wake word is **"Axel"**.

## Activation
1. **Assistant hotkey** (new, separate from dictation; configurable in Settings → General → Hotkeys): opens the floating assistant panel over any app with the mic listening. Reuse the existing assistant window (`src/helpers/agentWindowManager.js`, page `?agent=true`), re-pointed at AST-1's service instead of the upstream chat engine.
2. **Dictation prefix**: a finished dictation whose text starts with `Assistant` or `Axel` (optionally "Hey …", followed by `,` `:` or a pause) is not pasted; the remainder goes to the assistant with `source: "dictation"`, `spoken: true`. Hook it where finished dictations are routed today (the PA command bridge / prefix router — PA backend `voice/dispatch.ts` already has a deterministic prefix router; keep one router, add the assistant route there or right before it, whichever keeps a single source of truth).
3. **Wake word "Axel"** (Settings → Assistant & AI → Voice; opt-in, default off because it keeps the mic open and macOS shows the mic indicator): on-device keyword spotting only — no audio leaves the Mac until the wake word fires. Preferred engine: sherpa-onnx open-vocabulary keyword spotting (Apache-2.0, small zipformer KWS model, keyword "AXEL" given as tokens, no training) running in a utility process; fallback if sherpa is impractical: the existing Silero VAD + a local small ASR on ≤ 2 s utterances checking the first word. After "Axel", capture the utterance until a pause (VAD), transcribe with the dictation STT, send with `source: "wakeword"`, `spoken: true`. Suppress while a meeting is recording or dictation is active, and while the assistant itself speaks. False-accept guard: require a confidence threshold and ignore hits during system-audio playback of speech.

## Output: talk-back vs overlay
- Setting **Spoken answers**: Clever (default) · Always · Never. Also a voice picker and rate.
- **Clever** decides per answer, at the moment the first answer text is ready:
  - **Present → no speech, overlay only**, when any of: recent keyboard/mouse input (`powerMonitor.getSystemIdleTime()` < 15 s); a meeting/call app holds the mic (never speak into a call); the camera sees a face looking at the screen.
  - **Absent → speak** the answer (first 1–2 sentences for long answers, then "details are on screen").
  - Camera check: only when idle ≥ 15 s and an answer is ready; one short capture in a hidden renderer, face + rough frontal/eyes check (Chromium Shape Detection `FaceDetector` if available on macOS, else a small ONNX face detector via the existing onnxruntime); the camera is released immediately; setting "Use the camera to tell if you're looking" (default on, asks camera permission the first time, explains why). If permission is denied, Clever uses the other signals only.
- **TTS**: macOS speech (`say` / AVSpeechSynthesizer) with the voice matching the answer language; Esc or the assistant hotkey stops speech.
- **Overlay (top-right)**: a small transparent always-on-top window, click-through except its buttons, showing the live `step` events ("Searching meetings…", "Asking Haiku…", "Thread created"), then the short answer; auto-hides after ~8 s; click opens the session in Home (`assistant-open-session`). Shown for every assistant request that did not come from the Home view itself.

## Thread-finished ping
- When a T3 thread started from voice or the assistant finishes, play a short ping and deliver the result through the same output rule: spoken (Clever/Always) or the overlay. Quick intermediate replies use the Fast role. Source of truth for completion: the PA backend thread status the app already polls for the Threads strip.

## Contract
Consumes AST-1: `assistant-ask` / `createAssistantService().ask()` and its `event` stream. Until the service is wired, code takes the assistant as an injected dependency `{ ask(request), on("event", cb) }`, so it is testable with a fake.

## Acceptance
- Unit tests: prefix detection (de/en punctuation variants), Clever decision table, overlay state machine, wake-word gating (suppressed during meeting/dictation/speaking).
- In the running app: hotkey panel answers; "Axel, wann ist mein nächstes Meeting?" from across the room is spoken; the same while typing shows only the overlay.
