---
id: MTG-4
title: Stereo dual-mic mode with auto-selection and separation pipeline
status: verified (staging 2026-11-28)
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
"Peterson pipeline" = **Pedersen med3** two-microphone separation (Pedersen et al. 2008). Sources: the user's dual-mic separator project (Apache-2.0) — `worker/pedersen-med3-worker.js`, `worker/pedersen-wasm/*`, chain stages + `DUAL_MIC_CONFIG` in `src/app.js` (~l.55–84; extract into a pure module) — ported with LICENSE/NOTICE. Runs in the engine's `utilityProcess` (README architecture); the WASM glue is loaded with `initSync(fs.readFileSync(wasmPath))` (no `importScripts`), JS fallback kept, parity test between both. No NM code copied.
- **Capture**: meeting mic `getUserMedia` with `channelCount: {ideal: 2}`, AEC/NS/AGC off for dual-mic receivers; worklet `channelInterpretation: 'discrete'`, frames tagged with channel count; main downmixes for existing consumers, the engine keeps L/R.
- **Auto-select**: Meetings mic setting `auto` (default): when idle and on `devicechange`, prefer an input whose label matches a dual-mic receiver pattern (configurable, constant `/dji|mic mini|wireless mic(rophone)? rx/i`) with 2 channels; user override wins; never switches during a meeting. Hardware-dependent (verified with samples only).
- **Stereo detection** (reimplemented): first 180 s, blocks with RMS >= 0.003, stereo if RMS(L−R) >= max(0.006, 0.18·RMS); sticky; mode change = section cut.
- **Pipeline per stereo section** at 16 kHz (constants tuned there): Pedersen med3 -> channel leveling (gain 0.1–10×) -> per-speaker Silero **legacy** VAD (0.30 / 0.26 / 450 ms / 50 ms) -> combined score gate + adaptive noise floor -> bleed filter (28 dB) -> frame ownership (20 dB) -> p95 silence filter -> mask bridge/merge/pad -> dominant-speech recovery -> two compact mono clips + interval maps -> file transcription each (diarization off) -> timestamps mapped back.
- **Speaker ids**: stereo mic segments get `speaker` `mic-L` / `mic-R` (default labels "Mic L"/"Mic R", renamable via `note.speakers`); mono mic segments keep no `speaker` (self). Distinct from system diarization ids.
- **PA render fix** (`render.ts` ~l.42–49): `isSelfMic = source === "mic" && !speaker`; coalescing identity `isSelfMic ? "mic" : \`${source}:${speaker}\``; label from `note.speakers.get(speaker)` else default; self label only for `isSelfMic`. Test: alternating mic-L/mic-R within 5 s stay separate; mono unchanged.
- Live L/R activity indicator on the recording card.
- Tests: detector on synthetic signals; golden test on the 33 s stereo sample (per-speaker energy ratios vs the project's reference outputs within tolerance); negative case (one transmitter active -> one empty speaker).
