---
id: STT-1
title: Dictation + Meetings STT settings with one shared provider key
status: verified (staging 2026-11-28)
priority: P0
repo: openwhispr-pa
---
## Request
The speech-to-text category has two sections: **Dictation** and **Meetings**. A provider API key is entered once and works everywhere: a Soniox key entered under Dictation makes Soniox selectable for Meetings and for audio upload without entering it again.

## Draft acceptance
- Settings › Speech-to-text has exactly two sub-sections, Dictation and Meetings ("note recording" settings move into Meetings).
- One key store per provider; every STT surface (dictation, meetings, upload) lists every provider whose key is present.
- Entering or removing the Soniox key in one place is reflected in all three surfaces immediately.

## Technical spec
- Keys already live once per provider (`src/config/secretKeys.js`, `secureKeys`; `SONIOX_API_KEY` secure-only). The work is surfaces and routing; the main process always loads the saved key itself (never passed from the renderer).
- Settings › Speech-to-text tabs become `dictation | meetings` (`SpeechTab`, `SettingsPage.tsx`). Old `noteRecording` panel (`settings/MeetingSettings.tsx`) = Meetings tab; Upload panel (`settings/UploadSettings.tsx`) moves inside Meetings as a collapsible "Audio upload" block with toggle **Same as meetings** (`uploadFollowsMeetings`).
- **Upgrade safety**: `uploadFollowsMeetings` defaults to `true` only when the stored upload settings equal upstream defaults; any configured upload mode/provider/self-hosted URL keeps `false` (one-time migration flag).
- **One effective resolver** `resolveSurfaceTranscription(surface)` used by display, upload, retry and sections: returns `{ provider, realtimeModel?, fileModel?, options }`. When following meetings, upload uses the Meetings **file** model (STT-2 pairs). If the effective provider has no file model (e.g. deepgram/assemblyai streaming-only), upload shows a visible inline error and the picker asks for a file-capable provider; nothing silently falls back to another provider.
- `TranscriptionModelPicker` lists, per surface and model kind (realtime/file), each provider whose key is present and which supports it. One shared "Provider keys" dialog reachable from every picker.
- Deep links: settings ids `speechDictation`, `speechMeetings` (avoid the existing `"meetings"` -> `llms/noteFormatting` alias in `src/lib/settingsNav.ts`); stored `speechToTextTab` values `noteRecording`/`upload` migrate to `meetings`.
- Tests: picker shows Soniox for meetings + upload after only `sonioxApiKey` is set; removing it hides it; migration keeps configured upload; resolver error for streaming-only provider; deep-link mapping.
- `selectResolvedUploadTranscription` (`settingsStore.ts` ~l.3282) is replaced by the resolver; `UploadAudioView` `checkProviderReady` includes `sonioxApiKey`.
