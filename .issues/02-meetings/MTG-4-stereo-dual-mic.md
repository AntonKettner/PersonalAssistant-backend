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
"Peterson pipeline" = **Pedersen med3** two-microphone separation (Pedersen et al. 2008), as implemented in the user's dual-mic project and NM.
- **Capture**: meeting mic `getUserMedia` with `channelCount: {ideal: 2}`, AEC/NS/AGC off for dual-mic devices; worklet with `channelInterpretation: 'discrete'` emitting interleaved L/R when stereo (today every worklet reads only channel 0).
- **Auto-select**: Meetings mic setting gets `auto` (default): prefer an input whose label matches a dual-mic receiver pattern (DJI Mic / Mic Mini / "Wireless Microphone RX", configurable list) and that delivers 2 channels; re-evaluated on `devicechange`; user override wins. Signal-based detection (NM `audio-processor.js`: during the first 180 s, blocks with RMS >= 0.003, stereo if RMS(L−R) >= max(0.006, 0.18·RMS)) decides stereo processing; once stereo, stays stereo (a change cuts a section).
- **Pipeline per stereo section** (offline, in a Worker): Pedersen med3 (FastICA + STFT nFft 2048 / hop 512 / binary masks τ=1 + 3×1 median + remainder by lav + correlation re-split) using the Rust->WASM build with JS fallback from the dual-mic project -> `prepareDualMicChannels` (LP 8 kHz, energy leveling 0.1–10×) -> per-speaker Silero VAD -> combined score gate with adaptive noise floor -> bleed filter (28 dB) -> frame ownership (20 dB) -> p95 silence filter -> mask bridge/merge/pad -> dominant-speech recovery -> two compact mono clips + interval maps. Constants exactly as in NM `app/lib/dual-mic-processing.ts`.
- Each clip transcribed async (diarization off), speaker = channel (L = Speaker 1, R = Speaker 2; renamable), timestamps mapped back to the meeting timeline and interleaved.
- Live L/R activity indicator on the recording card.
- Sources: port the dual-mic project (Apache-2.0) worker `worker/pedersen-med3-worker.js` + `worker/pedersen-wasm/*` and its JS chain stages with LICENSE/NOTICE; NM-only stages (`prepareDualMicChannels`, score gate constants, worklet detector) are reimplemented from this spec, not copied.
- Tests: detector on synthetic signals; pipeline golden test on the short stereo sample (speaker clip energy ratios vs stored reference outputs within tolerance); negative case (one transmitter active -> one empty speaker).
