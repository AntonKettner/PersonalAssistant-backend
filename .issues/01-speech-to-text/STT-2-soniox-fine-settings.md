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
- New settings (store + `secretKeys`-free, plain settings), per surface `dictation` and `meetings` (upload follows meetings unless overridden): `soniox{Surface}Model`, `soniox{Surface}LanguageHints: string[]`, `soniox{Surface}LanguageIdentification: boolean`, `soniox{Surface}Diarization: boolean` (dictation default off, meetings default on), `soniox{Surface}EndpointDetection: boolean` (default on), and shared `sonioxRegion`. Context terms keep coming from the dictionary. Current option names, model ids (realtime `stt-rt-*`, async `stt-async-*`) and limits must be checked against https://soniox.com/docs before coding; model lists are fetched from Soniox `GET /v1/models` when a key exists, with a static fallback.
- `sonioxStreaming.js` takes these via its options instead of `streamLabel === "system"` heuristics (diarization default for the meeting system stream stays when the setting is unset).
- UI: a "Soniox options" disclosure under the picker when Soniox is selected (`TranscriptionModelPicker.tsx` ~l.412).
- Fix Phase A follow-up: when the transcript already has provider speaker labels (Soniox diarization), upstream post-stop local diarization must not overwrite them (skip or only map profiles onto existing labels). Test with a fake segment set.
