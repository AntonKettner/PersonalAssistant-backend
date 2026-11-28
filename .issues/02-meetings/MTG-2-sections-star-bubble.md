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
Reimplementation (no code copied, NM is proprietary) of New Media Sprachassistenten (NM) session mode.

**Architecture — meeting engine in the main process.** The renderer keeps capturing (mic + system audio, existing worklets/tap) and streams PCM to main as today (`preload.js` meeting PCM path). A main-side `MeetingEngine` (with a `worker_threads` worker for VAD/DSP) owns sectionizing, VAD, section transcription and persistence, so sections survive renderer reloads. VAD state and section status are pushed to the renderer over IPC for the star bubble.
- **State machine** (single source of truth): `idle -> recording(mode) -> draining -> finalized | failed`; `mute`, `unmute`, `channel-mode-change`, `manual-cut`, `stop`, `device-lost` are explicit events; a `devicechange` never switches the input of a running meeting.
- **Sectionizer** (pure, fake-clock tested): 500 ms tick; hard cut at 600 s; pause cut when the part had speech, length >= 180 s, VAD in pause, silence >= adaptive cutoff (pause lengths of last 60 s, target ceil(10/min · observed s / 60), target-th longest, clamp 0.2–1.0 s, EMA 0.3, recompute 1 s). Cuts also on stop, mute, mono<->stereo change, manual. Mic and system streams are cut at the **same** boundaries.
- **VAD**: Silero via the app's existing `onnxruntime-node` in the worker (model file bundled, MIT), positive 0.30, negative 0.25, redemption 1400 ms, min speech 400 ms; input resampled to 16 kHz.
- **Per section**: per stream, speech-only audio from VAD intervals (pad 800/800 ms, merge gaps < 700 ms; skip when no speech and VAD healthy) -> file transcription with the Meetings file model (STT-3 for Soniox, or any file-capable provider) -> max 3 in flight (6 while draining), 3 retries with 800 ms·n backoff -> commit strictly in section order, timestamps mapped to the meeting timeline, segments interleaved by time with `source` (`mic`/`system`) preserved.
  - System stream: diarization on; **speaker anchors** keep labels stable across sections: from section 2 on, prepend up to 4 already-identified speakers' 4 s reference clips separated by 2 s silence, then map the anchor speakers' ids to global ids and drop the anchor tokens.
  - Mic stream: single speaker "You", or two speakers in stereo dual-mic mode (MTG-4).
- **Persistence**: idempotent migrations (column/table existence checks, like `database.js` ~l.1482; no `user_version` bumps): `meeting_sections(id, note_id, section_index, started_ms, ended_ms, cut_reason, status, transcript_json, summary, error, created_at)`. `notes.transcript` (existing JSON segment shape) is written **once**, atomically, after stop when all sections are final, so PA ingest never synthesizes a partial meeting; during recording, text lives only in `meeting_sections`.
- **Star bubble** (NM "ghost bubble", look kept: bubble shape, star glyph text, typing motion; only colors from theme tokens): types 2–3 chars per tick every `(18 + rand·95)·2` ms while VAD = speech, words of 3–8 stars, catch-up on focus (18 chars/s, max 8 s); click = manual cut; then freezes into a pending placeholder with status badge (queued / transcribing / done / failed + "Retry now"); a fresh bubble starts on next speech.
- **Modes**: `meetingMode: "sections" | "live"`, default `sections` (NM default) when the Meetings provider has a file model, else `live`. `live` = existing realtime path unchanged. No-speech stop (Phase A) uses committed section speech in sections mode.
- Tests: sectionizer rules (fake clock), engine state machine transitions, ordering with out-of-order completions/retries, anchor mapping, single atomic transcript publish, bubble render states.
