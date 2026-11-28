---
id: STT-3
title: Soniox for audio upload (async)
status: verified (staging 2026-11-28)
priority: P0
repo: openwhispr-pa
---
## Request
Audio-file upload can also use Soniox once the key exists, with the same fine-grained settings (diarization etc.).

## Draft acceptance
- Upload offers Soniox (async file API) with diarization; the resulting note has speaker-labelled segments.
- Verified against the stereo dual-mic samples.

## Technical spec
- New `src/helpers/sonioxTranscription.js` (main process; key from `environmentManager.getSonioxKey()`, base URL via the existing `SonioxStreaming.apiBaseUrl(region)`): `POST /v1/files` (multipart `file`, `client_reference_id` = local job uuid) -> `POST /v1/transcriptions {model: <selected file model>, file_id, language_hints, language_hints_strict, enable_speaker_diarization, enable_language_identification, context:{terms}, client_reference_id}` -> poll `GET /v1/transcriptions/{id}` -> `GET .../transcript` -> cleanup. Abortable, duration-scaled timeout.
- **Size**: the Soniox file route bypasses the 25 MB BYOK cap (`transcriptionRoute.ts` ~l.40, `ipcHandlers.js` ~l.14444, `UploadAudioView.tsx` ~l.631), like AssemblyAI; limit = Soniox's 300 min.
- **Remote cleanup journal** `soniox_remote_jobs(id, client_reference_id, region, key_fingerprint (sha256 prefix, never the key), file_id, transcription_id, state, created_at)` written before each remote call. After terminal state or abort: delete transcription (409 while processing -> retry), then file. A sweep runs at startup, after each job, and every 10 min while journal rows are pending; for an upload/create whose response was lost it lists files/transcriptions and checks each candidate's metadata (`GET /v1/files/{id}`, `GET /v1/transcriptions/{id}`) for our `client_reference_id`, then deletes it. Key rotation waits for in-flight creates (serialized). Only rows whose fingerprint matches the current key are swept. **Key change**: the new key is persisted immediately; pending rows are swept asynchronously with the captured old key; rows that still cannot be cleaned are marked `orphaned` and Settings shows "N remote uploads could not be deleted; Soniox removes them after 30 days".
- Returns `{ text, segments: [{ start, end, speaker, text }], diarized }` from tokens.
- Upload catalog filters by model capability (file model present), not provider id; routes renderer + main added together.
- `fileTranscription.ts`: Soniox counts as native diarization (`shouldUseByokDiarize`) so local diarization never overwrites its speakers; options pass through `transcribeAudioFileByok`.
- Same module is the section transcriber for MTG-2/MTG-4.
- Tests: mock HTTP server (upload, poll states incl. error, tokens -> segments, cleanup on success/failure/abort, 409 retry, lost-create sweep), routing test that Soniox file paths never reach the OpenAI-compatible branch, > 25 MB file accepted.
