---
id: STT-2
title: Soniox fine-grained settings everywhere
status: verified (staging 2026-11-28)
priority: P0
repo: openwhispr-pa
---
## Request
Both Dictation and Meetings expose Soniox's fine-grained settings, e.g. speaker recognition (diarization) so speakers are recorded as well.

## Draft acceptance
- Per surface: model, region, language hints, speaker diarization, endpoint detection, custom context/terms (dictionary), and any other documented Soniox option that applies to that surface.
- Meeting transcripts store speaker labels from Soniox diarization (and are not overwritten by the upstream post-stop diarization — known follow-up from Phase A).

## Technical spec
Facts: realtime `stt-rt-v6`, async `stt-async-v6`; `GET /v1/models` returns `transcription_mode` and `languages`.
- **Routing**: remove `soniox` from `STREAMING_ONLY_PROVIDERS` (`transcriptionRoute.ts` ~l.110; it hides Soniox from upload via `ModelRegistry.ts` ~l.483). `isStreamingOnlySelection(provider, model)` becomes model-aware and fails closed (soniox with an unset model or any non-file model -> true), which keeps every dictation streaming gate (`audioManager.js` ~l.4850/5286, `dictationStreamingRouting.js` ~l.219) on the streaming path; test that Soniox dictation still streams; an explicit `soniox` branch before the generic batch fallback (`transcriptionRoute.ts` ~l.523) keeps the missing-key error and never falls through to OpenAI. `resolveByokModel` gets a `soniox` branch that never rewrites a realtime id to a batch id; file routes reject `stt-rt-*`.
- **Paired models**: Dictation: realtime model. Meetings: realtime model (live mode / live preview) **and** file model (sections, upload). Provider entry `appTranscriptionProviders.js`: realtime `stt-rt-v6`, file `stt-async-v6`; lists refreshed from `/v1/models` when a key exists, static fallback otherwise.
- **Options** (per surface `dictation`/`meetings`; upload follows meetings): `languageHints[]`, `languageHintsStrict`, `languageIdentification`, `diarization` (dictation off, meetings on), shared `sonioxRegion`; realtime-only `endpointDetection` (on), `maxEndpointDelayMs`. Context terms from the dictionary. Endpoint options hidden for file models.
- `sonioxStreaming.js` takes options explicitly. Normalized options are part of **both** connection keys: `dictationConnectionKey` (`ipcHandlers.js` ~l.12209) and `getMeetingConnectionKey` / `resolveMeetingTranscriptionOptions` (`meetingStreamingProviders.js` ~l.33, `meetingTranscriptionRouting.js` ~l.109). Finalized tokens flush on finalize and after 1.5 s without new finals, independent of `<end>`.
- UI: "Soniox options" disclosure under the picker; region label stops using `transcription.corti.environment`.
- **Provider speakers win**: when segments carry provider speaker ids, post-stop sherpa clustering / `mergeWithTranscript` (`ipcHandlers.js` `_startOrSkipDiarization`, `transcriptSpeakerState.ts` ~l.111) does not replace them; only profile/name matching onto existing ids. Unit test with fake segments.
