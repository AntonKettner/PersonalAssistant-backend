---
id: MTG-4
title: Stereo dual-mic mode with auto-selection and separation pipeline
status: specced
priority: P0
repo: openwhispr-pa
---
## Request
The stereo mode from New Media Sprachassistenten becomes a feature: when a dual-microphone system (e.g. DJI Mic with two transmitters) is connected, it is selected automatically for meeting transcription and the stereo input is handled accordingly, including the separation pipeline ("Peterson pipeline" as spoken — exact name to be identified in the source repos) and all its other stages.

## Draft acceptance
- Dual-mic receiver detected and auto-selected for meetings (user can override).
- Stereo channels are kept (no downmix), processed by the ported pipeline, and attributed to two speakers.
- Verified with the recorded stereo samples from the dual-mic project.

## Technical spec
"Peterson pipeline" = **Pedersen med3** two-microphone separation (Pedersen et al. 2008). Sources: the user's dual-mic separator project (Apache-2.0) — `worker/pedersen-med3-worker.js`, `worker/pedersen-wasm/*`, and the chain stages + `DUAL_MIC_CONFIG` in `src/app.js` (~l.55–84; extract into a pure module, budget for untangling the global `config`) — ported with LICENSE/NOTICE. No NM code is copied.
- **Capture**: meeting mic `getUserMedia` with `channelCount: {ideal: 2}` and AEC/NS/AGC off when the device is a dual-mic receiver; mic worklet uses `channelInterpretation: 'discrete'` and sends interleaved L/R to main (today it reads only channel 0).
- **Auto-select**: Meetings mic setting `auto` (default): at meeting start prefer an input whose label matches a dual-mic receiver pattern (configurable list, default `/dji|mic mini|wireless mic(rophone)? rx/i`) and delivers 2 channels; user override wins; never switches during a running meeting. Hardware-dependent: verified with samples, not real hardware.
- **Stereo detection** (signal-based, reimplemented): during the first 180 s, blocks with RMS >= 0.003, stereo if RMS(L−R) >= max(0.006, 0.18·RMS); once stereo, stays stereo (mode change = section cut).
- **Pipeline per stereo section** in the engine worker (`worker_threads`, WASM with JS fallback) at 16 kHz (the rate the constants were tuned at; resample from capture rate first): Pedersen med3 -> channel leveling (energy gain 0.1–10×) -> per-speaker Silero VAD (0.30 / 0.26 / 450 ms / 50 ms — not the session VAD values) -> combined score gate with adaptive noise floor -> bleed filter (28 dB) -> frame ownership (20 dB) -> p95 silence filter -> mask bridge/merge/pad -> dominant-speech recovery -> two compact mono clips + interval maps.
- Each clip transcribed via the file model with diarization off; speaker = channel (L = "Speaker 1", R = "Speaker 2", renamable); timestamps mapped back and interleaved.
- **PA render fix** (`PersonalAssistant/packages/backend/src/ingest/openwhispr/render.ts` ~l.42): a `mic` segment with an explicit `speaker` renders that speaker instead of the self label.
- Live L/R activity indicator on the recording card.
- Tests: detector on synthetic signals; pipeline golden test on the 33 s stereo sample (per-speaker energy ratios vs the project's reference outputs within tolerance); negative case (one transmitter active -> one empty speaker); render.ts mic+speaker case.
