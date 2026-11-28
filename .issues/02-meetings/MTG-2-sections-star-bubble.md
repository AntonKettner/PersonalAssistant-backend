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
Reimplementation (no code copied, NM is proprietary) of New Media Sprachassistenten (NM) session mode, on the **Meeting audio architecture** in the README (engine, rates, single writer, finalization, reload, test hook).
- **Sectionizer** (pure, sample-clock driven, fake-clock tested): 500 ms tick; hard cut at 600 s; pause cut when the part had speech, length >= 180 s, VAD in pause, silence >= adaptive cutoff (pause lengths of last 60 s, target ceil(10/min · observed s / 60), target-th longest, clamp 0.2–1.0 s, EMA 0.3, recompute 1 s). Cuts also on stop, mute, mono<->stereo change, manual. Mic and system streams cut at the same boundaries.
- **Session VAD**: Silero legacy, positive 0.30, negative 0.25, redemption 1400 ms, min speech 400 ms.
- **Per section and stream**: speech-only audio from VAD intervals (pad 800/800 ms, merge gaps < 700 ms; skip when no speech and VAD healthy) -> file transcription with the Meetings file model (STT-3 for Soniox, or any file-capable provider) -> mic jobs up to 3 in flight (6 while draining), 3 retries with 800 ms·n backoff -> commit strictly in section order; timestamps mapped to the meeting timeline; segments interleaved by time with `source` preserved.
  - **System stream** (diarization per the Meetings setting): when diarization is on, jobs run sequentially and use **speaker anchors** (NM technique): from section 2 on, prepend up to 4 known speakers' 4 s reference clips separated by 2 s silence, map anchor speakers to global ids, drop anchor tokens. If mapping is ambiguous, fall back to section-scoped labels (`S3·Speaker 2`). Anchor seconds are recorded separately in the usage ledger.
  - **Mic stream**: mono -> self (no `speaker`); stereo dual-mic -> `mic-L`/`mic-R` (MTG-4).
- **Persistence** (idempotent migrations, column/table checks, no `user_version` bump): `meeting_sessions(note_id, mode, state, published_at)`, `meeting_sections(id, note_id, section_index, stream, started_ms, ended_ms, cut_reason, status, audio_path, transcript_json, summary, error, created_at)`. `notes.transcript` keeps its existing JSON segment shape.
- **No-speech stop** (Phase A) in sections mode uses live VAD evidence (speech intervals >= 1.2 s), not committed text, so a talking meeting is never stopped before its first section commits.
- **Star bubble** (NM "ghost bubble", look kept: shape, star-glyph text, typing motion; colors from tokens): types 2–3 chars per tick every `(18 + rand·95)·2` ms while VAD = speech, words of 3–8 stars, catch-up on focus (18 chars/s, max 8 s); click = manual cut; freezes into a pending placeholder with status badge (queued / transcribing / done / failed + "Retry now"); a fresh bubble starts on next speech. VAD state and section status reach the renderer via IPC events.
- **Modes**: `meetingMode: "sections" | "live"`, default `sections` when the Meetings provider has a file model, else `live` (existing path unchanged).
- Tests: sectionizer rules, engine state machine (incl. owner loss -> drain, crash recovery), ordering with out-of-order completions/retries, anchor mapping + fallback, single publish after all sections terminal, PA finalization gate, bubble render states.
