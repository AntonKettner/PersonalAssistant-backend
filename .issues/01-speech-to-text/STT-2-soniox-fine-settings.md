---
id: STT-2
title: Soniox fine-grained settings everywhere
status: specced
priority: P0
repo: openwhispr-pa
---
## Request
Both Dictation and Meetings expose Soniox's fine-grained settings, e.g. speaker recognition (diarization) so speakers are recorded as well.

## Draft acceptance
- Per surface: model, region, language hints, speaker diarization, endpoint detection, custom context/terms (dictionary), and any other documented Soniox option that applies to that surface.
- Meeting transcripts store speaker labels from Soniox diarization (and are not overwritten by the upstream post-stop diarization — known follow-up from Phase A).

## Technical spec
Facts (docs.soniox.com, 2026-11-28): realtime `stt-rt-v6`, async `stt-async-v6`; `GET /v1/models` returns `transcription_mode` and `languages`.
- **Paired models per surface**: Dictation: realtime model. Meetings: realtime model (live mode / live preview) **and** file model (sections mode, upload). `appTranscriptionProviders.js` Soniox entry gets `streaming: stt-rt-v6` + `batchModel: stt-async-v6`; `resolveByokModel` (`transcriptionRoute.ts` ~l.294) gets a `soniox` branch so no path falls back to `gpt-transcribe`. Model lists refreshed from `/v1/models` when a key exists, static fallback otherwise.
- **Options** (plain settings, per surface `dictation`/`meetings`; upload follows meetings): `languageHints: string[]`, `languageHintsStrict`, `languageIdentification`, `diarization` (dictation default off, meetings default on), shared `sonioxRegion`; realtime-only: `endpointDetection` (default on), `maxEndpointDelayMs`. Context terms keep coming from the dictionary. Endpoint options are hidden for file models.
- `sonioxStreaming.js`: takes options explicitly; normalized options are part of the prewarm/connection-reuse key (`ipcHandlers.js` ~l.12209) so a changed setting never reuses a stale socket; finalized tokens are flushed independently of `<end>` (on finalize and after 1.5 s without new finals) so disabling endpoint detection cannot hold text until stop.
- UI: "Soniox options" disclosure under the picker; fix the misused `transcription.corti.environment` i18n key for the region label (`TranscriptionModelPicker.tsx` ~l.419).
- **Diarization preservation**: segments carrying provider speaker labels keep them through the delayed post-stop local diarization merge (only map speaker profiles/names onto existing labels). Unit test with fake segments.
