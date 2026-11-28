# 07 — OpenWhispr PA Fork (Voice Front-End: Meetings + Push-to-Talk)

## 1. Why a Fork & What It Owns

Stock OpenWhispr has no Soniox support, and its meeting auto-end only reacts to audio energy, so room noise or background audio keeps a finished meeting recording indefinitely. Spokenly-style push-to-talk for computer commands also belongs in the same always-running voice app. PersonalAssistant therefore ships a fork, **OpenWhispr PA**, as its single voice front-end:

| Capability | Owner |
| --- | --- |
| Meeting recording, transcript persistence (`transcriptions.db`) | Fork |
| Soniox real-time STT for meetings and push-to-talk | Fork (§3) |
| No-speech meeting stop condition | Fork (§4) |
| Push-to-talk dictation (paste at cursor) | Fork (upstream feature + Soniox) |
| Push-to-talk **command** (text -> PA voice dispatch) | Fork (§5) -> PA [05](./05-voice-dispatch-talkback.md) |
| Routing, synthesis, repo writes, triage, Downloads, Talk-Back | PA backend ([03](./03-ingest-openwhispr.md)–[05](./05-voice-dispatch-talkback.md)) |

This supersedes PA's own dictation engine and HUD ([02](./02-dictation-spokenly-soniox.md)) for v1; spec 02's Soniox protocol section remains the reference for the fork's Soniox client.

---

## 2. Fork Repository & Maintenance

- **Repo:** separate Git repo `openwhispr-pa` (local `~/Privat/openwhispr-pa`), forked from `OpenWhispr/openwhispr` tag `v1.12.2` (MIT). `upstream` remote tracks OpenWhispr; PA work lives on `pa/main` as small commits (new files plus minimal registration hunks) so each upstream release rebases cleanly. Publishing the fork to GitHub needs explicit user approval.
- **Identity:** `appId: com.personalassistant.openwhispr`, `productName: "OpenWhispr PA"`. `package.json` `name` stays `open-whispr`, so the userData dir and `transcriptions.db` path are unchanged and existing notes carry over. The stock app is removed after the fork is verified (both must never run at once); macOS TCC permissions are re-granted once for the new bundle ID.
- **Updates:** `electron-updater` is disabled (an upstream release would otherwise replace the fork). Updates come only from rebasing on upstream tags.
- **Toolchain:** `bun install` / `bun run` per user policy. If the upstream native/postinstall chain cannot run under bun, stop and ask before falling back to npm.
- **Untouched:** cloud accounts, enterprise policy, and other providers keep upstream behavior. The fork has no PA-specific coupling except the §5 command bridge; PA reads the fork's DB read-only ([03 §1](./03-ingest-openwhispr.md)).

---

## 3. Soniox Real-Time Provider (`src/helpers/sonioxStreaming.js`)

- Implements the same client contract as `deepgramStreaming.js` (`connect`, `sendAudio`, `finalize`/`disconnect`, callbacks `onPartialTranscript`, `onFinalTranscript`, `onError`, `onSessionEnd`, `onConnectionLost`), registered as `soniox-realtime` in `STREAMING_CLIENT_BY_PROVIDER` (meetings) and in dictation streaming routing (push-to-talk), modeled on `elevenlabs-realtime` as a **saved-key provider** (`SAVED_KEY_PROVIDERS`; key in upstream's secure key store, never logged).
- Protocol per [02 §2](./02-dictation-spokenly-soniox.md): WS `wss://stt-rt[.region].soniox.com/transcribe-websocket` with `Authorization: Bearer <key>` (config-message `api_key` is deprecated), first message config `{ model, audio_format: "pcm_s16le", sample_rate, num_channels: 1, language_hints, enable_endpoint_detection: true, enable_speaker_diarization, context }`, then binary PCM16.
  - `model` default `stt-rt-v6` (Settings); `region` selectable (`us`/`eu`/`jp`/`in`).
  - `context.terms` from upstream's custom dictionary; `language_hints` from the language setting.
  - Speaker diarization on the meeting **system** channel only; Soniox speaker numbers map to transcript `speaker` so PA renders `Speaker N` ([03 §3](./03-ingest-openwhispr.md)).
- Token handling: non-final tokens -> `onPartialTranscript`; final tokens accumulate and flush to `onFinalTranscript` on endpoint (`<end>`) or finalize; `<end>`/`<fin>` markers never reach text.
- Keepalive: send `{"type":"keepalive"}` every `10s` without audio (Soniox closes idle sessions after `20s`).
- Errors: auth/config errors -> `onError` (no retry); socket loss -> `onConnectionLost` (upstream reconnect path).

---

## 4. No-Speech Meeting Stop (`meetingAutoEndController.js`)

Adds a third evidence source beside upstream's `ownership` and energy `fallback`; whichever fires first stops the recording.

- **Scope:** every meeting recording, including mic-only and in-person sessions that upstream's energy auto-end does not cover (a speech-based stop never fires while people talk).
- **Speech signal:** a finalized transcript segment from either channel containing `>= 3` words. Audio energy, partials, and empty finals never count, so room noise, music, or fan hum cannot keep a recording alive.
- **Stop:** when `now - lastSpeechAt >= meeting.no_speech_stop_min` (default `15`, range `5`–`60`, Settings), stop with reason `no-speech` through the normal stop path, so the note is persisted exactly like a manual stop.
- **Warning:** `2 min` before the stop, a notification offers **Keep recording**, which resets `lastSpeechAt` to now.
- **Sleep:** wall-clock time since the last speech counts, including sleep; on wake a session already past the limit stops immediately.
- Provider-independent (Soniox, other cloud providers, and local whisper all produce finalized segments).

---

## 5. Push-to-Talk Command Bridge (`src/helpers/paCommandBridge.js`)

- A second push-to-talk hotkey, **Command** (hold to talk, configurable; default `Right Option`), records with the same streaming pipeline as dictation but delivers the final text to PA instead of pasting.
- Delivery: `POST /api/voice/dispatch` with `VoiceDispatchRequestSchema` (`{ text }`) over the unix socket `$PA_STATE_DIR/pa.sock` (default `~/.local/state/personal-assistant/pa.sock`) using Node `http` `socketPath`; timeout `12s` (PA's thread dispatch deadline is `10s`, [05 §1](./05-voice-dispatch-talkback.md)).
- Result: PA's `VoiceDispatchResponseSchema` (`{ route, status: queued | launched | rejected | unknown, message, thread? }`) is shown in the fork's notification/HUD. With `thread` the toast reads "Sent to <thread title>" with an **Open** action that shows the thread in the Threads tab. `unknown` means the message may already be in T3: the text is copied to the clipboard with "may have been delivered — check Threads" and never re-sent. If PA is unreachable, times out, returns non-2xx, an unparseable body, or `status: "rejected"`, the text is copied to the clipboard and a notification says so (nothing is lost, nothing is pasted).
- **Threads and Insights tabs:** the main process talks to PA over the same `pa.sock` client (`/api/threads*`, `/api/thread-categories*`, `/api/usage/*`) and exposes it through IPC (`src/helpers/paThreadsIpc.js`); renderers never open the socket.
- Normal dictation hotkey behavior (paste at cursor) is unchanged.

---

## 6. Verification

1. **Fork unit tests** (upstream test runner): Soniox client against a mock WS (config message, keepalive timing, partial/final split, `<end>` stripping, speaker mapping, auth error vs connection loss); no-speech controller with a fake clock (warning, Keep recording reset, stop reason, sleep past limit, energy-only activity never resets); command bridge against a temp unix-socket server (success, PA down -> clipboard, timeout).
2. **Upstream suite** stays green on `pa/main`.
3. **Manual smoke:** Soniox meeting of 2 min, then 16 min of silence with background noise -> recording stops with `no-speech` and PA ingests the note; push-to-talk dictation pastes; Command push-to-talk reaches PA's dispatcher.
