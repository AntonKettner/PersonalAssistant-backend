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
- New `src/helpers/sonioxTranscription.js` (main process): `POST /v1/files` (multipart `file`) -> `POST /v1/transcriptions {model: stt-async-v6, file_id, language_hints, language_hints_strict, enable_speaker_diarization, enable_language_identification, context:{terms}}` -> poll `GET /v1/transcriptions/{id}` (`queued|processing|completed|error`) -> `GET .../transcript` -> cleanup. Bearer auth with the key loaded in main; base URL from an allowlist per `sonioxRegion` (`api.soniox.com`, `api.eu|jp|in.soniox.com`). Abortable, duration-scaled timeout.
- **Remote cleanup**: remote file/transcription ids recorded in table `soniox_remote_jobs(id, file_id, transcription_id, created_at, state)` before use; after completion/error/abort, delete transcription (only once terminal; 409 -> retry later) then file; a startup sweep retries pending deletions; rows removed when both deletes succeed or 404.
- Returns `{ text, segments: [{ start, end, speaker, text }], diarized }` from tokens (`start_ms/end_ms/speaker`).
- **Routing**: keep `soniox` in `STREAMING_ONLY_PROVIDERS` (it also drives dictation); add an explicit file-model exception like AssemblyAI's (`transcriptionRoute.ts` ~l.116) plus a `soniox` route/branch in renderer route resolution and in `ipcHandlers.js` `transcribe-audio-file-byok`, added atomically; realtime model ids are rejected on file paths.
- `fileTranscription.ts`: Soniox counts as native diarization (`shouldUseByokDiarize`, ~l.246) so local sherpa diarization never overwrites its speakers; Soniox options pass through `transcribeAudioFileByok`.
- Same module is the section transcriber for MTG-2/MTG-4.
- Tests: mock HTTP server (upload, poll states incl. error, tokens -> segments, cleanup on success/failure/abort, 409 retry, startup sweep), routing test that Soniox file paths never reach the OpenAI-compatible branch.
