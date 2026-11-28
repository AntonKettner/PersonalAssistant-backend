---
id: MTG-2
title: Sectioned recording (3–10 min) + star bubble
status: specced
priority: P0
repo: openwhispr-pa
---
## Request
Default meeting behavior matches the user's New Media Sprachassistenten app: the recording is divided into sections of at least 3 and at most 10 minutes. Clicking the **star bubble** (taken over from New Media Sprachassistenten, look included) transcribes/closes the current speech section and opens a new one.

## Draft acceptance
- Section cut rules and thresholds ported from New Media Sprachassistenten (exact algorithm in the technical spec).
- Star bubble ported visually and behaviorally; each closed section is finalized (transcript + section summary) while recording continues.
- Sections are persisted and shown in the meeting detail.

## Technical spec
Reimplementation (no code copied, NM is proprietary) of New Media Sprachassistenten (NM) session mode with the algorithm and constants below:
- **Sectionizer** (`src/helpers/meetingSectionizer.ts`, pure, fake-clock testable): 500 ms tick; hard cut at 600 s; pause cut when the part had speech, length >= 180 s, VAD in pause, and silence >= adaptive cutoff (pause lengths of last 60 s, target ceil(10/min · observed s / 60), take target-th longest, clamp 0.2–1.0 s, EMA 0.3, recompute 1 s). Also cut on stop, mute, mono<->stereo change, and `cutNow('manual')`.
- **VAD**: Silero via `@ricky0123/vad-web` (legacy model, positive 0.30, negative 0.25, redemption 1400 ms, min speech 400 ms), models bundled as local assets (no CDN), onnxruntime-web WASM in the renderer.
- **Section pipeline** (`meetingSectionPipeline`): on cut, PCM of that part (16 kHz; stereo kept, see MTG-4) -> mono: speech-only WAV from VAD intervals (pad 800/800 ms, merge gaps < 700 ms; skip upload when no speech and VAD healthy) -> async transcription with the Meetings provider (Soniox async via STT-3, or any file-capable provider) -> max 3 in flight (6 after stop), 3 retries with 800 ms·n backoff -> commit strictly in section order. Timestamps mapped back to the meeting timeline.
- **Persistence**: new table `meeting_sections(id, note_id, section_index, started_ms, ended_ms, cut_reason, status, transcript_json, summary, error, created_at)`; final note `transcript` = concatenated committed sections, so PA ingest (reads `notes`) keeps working unchanged. Recording state survives renderer reload (sections already committed stay).
- **Star bubble** (NM `app/components/chat-display.tsx` "ghost bubble"): Tailwind bubble with star placeholder text that types 2–3 chars per tick at `(18 + rand·95)·2` ms while VAD = speech, words of 3–8 stars, catch-up on focus (18 chars/s, max 8 s); click = `cutNow('manual')`; then freezes into a pending placeholder with state badge (queued/transcribing/done/failed + "Retry now"), and a fresh bubble starts on next speech. Restyled to the new theme tokens (BRD-2) but same behavior.
- **Mode**: Meetings setting `meetingMode: "sections" | "live"`, default `sections` (NM default). `live` = existing realtime streaming. No-speech stop (Phase A) applies in both modes, using committed section speech as evidence in sections mode.
- Tests: sectionizer cut rules with fake clock (hard cut, pause cut, min length, adaptive cutoff, manual cut), pipeline ordering with out-of-order completions and retries, bubble component render states.
