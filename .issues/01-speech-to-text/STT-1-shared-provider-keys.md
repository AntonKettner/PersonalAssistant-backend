---
id: STT-1
title: Dictation + Meetings STT settings with one shared provider key
status: specced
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
- Keys already live once per provider (`src/config/secretKeys.js`, `secureKeys` via `safeStorage`; `SONIOX_API_KEY` secure-only). No key model change: the work is in surfaces and routing.
- Settings › Speech-to-text tabs become `dictation | meetings` (`SpeechTab` in `SettingsPage.tsx`). The old `noteRecording` panel (`settings/MeetingSettings.tsx`) is the Meetings tab; the Upload panel (`settings/UploadSettings.tsx`) moves inside Meetings as a collapsible "Audio upload" block with a toggle **Same as meetings** (default on; new `uploadFollowsMeetings` setting, when on `upload*` provider/model are derived from `meeting*` at use time, never copied).
- `TranscriptionModelPicker` lists, for every surface, each provider whose key is present (`hasKey(provider)` from the store) and which supports that surface (realtime vs file). Key entry UI is one shared "Provider keys" block reachable from every surface's picker ("Add key" opens the same dialog).
- Old `noteRecording`/`upload` deep links (`initialSubTab`) map to `meetings`.
- Tests: picker renders Soniox for meetings and upload after only `sonioxApiKey` is set; removing the key hides it everywhere; deep-link mapping.
