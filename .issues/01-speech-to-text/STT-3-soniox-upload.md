---
id: STT-3
title: Soniox for audio upload (async)
status: specced
priority: P0
repo: openwhispr-pa
---
## Request
Audio-file upload can also use Soniox once the key exists, with the same fine-grained settings (diarization etc.).

## Draft acceptance
- Upload offers Soniox (async file API) with diarization; the resulting note has speaker-labelled segments.
- Verified against the stereo dual-mic samples.

## Technical spec
- New `src/helpers/sonioxTranscription.js`: Soniox async REST (`POST /v1/files` upload -> `POST /v1/transcriptions {file_id, model, language_hints, enable_speaker_diarization, enable_language_identification, context}` -> poll `GET /v1/transcriptions/{id}` -> `GET .../transcript` -> delete file + transcription). Bearer auth with the saved key; region base URL per `sonioxRegion`; abortable; timeout scaled to duration. Verify endpoints/field names against current docs.
- Returns `{ text, segments: [{ start, end, speaker, text }] }` built from tokens (speaker changes and sentence ends split segments).
- Remove `soniox` from `STREAMING_ONLY_PROVIDERS` (`transcriptionRoute.ts` l.110), add route + branch in `ipcHandlers.js` `transcribe-audio-file-byok`, add async model entry in `appTranscriptionProviders.js`.
- This module is also the section transcriber for MTG-2/MTG-4 (one code path for upload and sections).
- Tests: mock HTTP server (upload, poll states incl. error, transcript tokens -> segments with speakers, cleanup on success and failure, abort). Live check in REL-1 with a real sample.
