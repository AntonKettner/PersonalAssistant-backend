# 02 — Dictation Engine (Spokenly Replacement & Soniox Real-Time API)

## 1. Spokenly (`2.18.11`) Feature Parity

| Feature | PersonalAssistant Design |
| --- | --- |
| Toggle dictation hotkey | Electron `globalShortcut` (`dictation.hotkey`, default `CommandOrControl+Shift+Space`; v1 is toggle-only, failed registration reported in Tray/Settings; global `Esc` registered **only** while `recording`) |
| Floating HUD panel | Non-activating `type: 'panel'` window with live waveform + streaming Soniox interim/final text |
| Soniox real-time streaming STT | Backend WS client (`wss://stt-rt[.region].soniox.com/transcribe-websocket`) with `Authorization: Bearer <key>` upgrade header |
| Custom vocabulary & languages | `dictation.custom_terms[]` (`context.terms`) + `dictation.languages[]` (`language_hints`) |
| Modes & opt-in AI cleanup | `dictation.modes[]` (`verbatim` default for zero latency; cleanup runs when `mode.prompt` is non-empty, bounded by `cleanup_deadline_ms`) |
| Per-app automatic mode switching | Queries `macos-helper active-app` at start and selects first mode whose `apps[]` matches `bundleId` |
| Word replacements & formatting | `smart_spacing`, `smart_capitalization`, and deterministic `word_replacements[]` |
| Output delivery & Maccy-safe paste | `paste_at_cursor`, `paste_and_send`, `copy_clipboard`, `voice_dispatch`; `macos-helper paste` with focus check, `IsSecureEventInputEnabled()`, and `org.nspasteboard.TransientType` |
| Searchable history & audio cues | SQLite `dictation_history` (records `configured_output` + `delivered_output`; cancelled sessions omitted) + `assets/start.wav` & `assets/end.wav` |

---

## 2. Soniox Real-Time WebSocket Client (`packages/backend/src/dictation/soniox.ts`)

1. **Endpoint & Auth:**
   - Regions: `us` (`wss://stt-rt.soniox.com/transcribe-websocket`), `eu` (`stt-rt.eu.soniox.com`), `jp` (`stt-rt.jp.soniox.com`), `in` (`stt-rt.in.soniox.com`). Test loopback URL override via `PA_TEST_SONIOX_WS_URL` when `PA_TEST_MODE=1`.
   - Connects via Bun `WebSocket` with upgrade header `Authorization: Bearer <soniox_api_key>`.
2. **Startup Config & PCM Pre-Buffering:**
   - Sends JSON frame: `{ model: effectiveModel, audio_format: "pcm_s16le", sample_rate: 16000, num_channels: 1, language_hints: languages, enable_endpoint_detection: true, context: { terms: custom_terms } }` (`effectiveModel = mode.stt_model ?? dictation.model`).
   - Buffers incoming binary PCM chunks in memory (up to `5 MB`) while the Soniox socket connects so initial words are never clipped.
3. **Token Stream & End-of-Stream Drain:**
   - Filters out endpointing/control tokens (`token.text === "<end>" || token.text === "<fin>"`).
   - Concatenates confirmed (`is_final === true`) and interim (`is_final === false`) token `.text` fields with `""`, emitting `dictation.tokens` via SSE.
   - **Drain Handshake:** On stop, renderer closes the audio `MessagePort` -> Main ends the chunked `POST /api/dictation/sessions/:id/audio` stream -> `POST /api/dictation/sessions/:id/stop` awaits stream drain + outgoing PCM queue completion -> sends **empty text frame (`ws.send("")`)** and waits up to `4000ms` for `{ finished: true }`.
   - On disconnect/timeout, marks `partial: true`, coerces delivery to `copy_clipboard` (never auto-executing `paste_and_send` or `voice_dispatch`), and emits `voice.hud_alert`.

---

## 3. Session State Machine & Delivery (`packages/backend/src/dictation/session.ts`)

Single in-memory session (`idle` -> `recording` -> `finishing` -> `idle`):
1. Hotkey in `idle` calls `macos-helper active-app` -> pins `{ pid, bundleId }`, aborts any playing Talk-Back audio, plays `start.wav` **before** opening `getUserMedia`, registers temporary global `Esc`, and starts `new AudioContext({ sampleRate: 16000 })` + `AudioWorklet` in the HUD (`backgroundThrottling: false`, local RMS computation).
2. Hotkey in `recording` stops capture and transitions to `finishing`; hotkey in `finishing` is ignored; `Esc` / Cancel posts `/cancel` and discards without pasting or inserting into `dictation_history`.
3. Post-processing applies `mode.smart_spacing ?? dictation.smart_spacing`, `mode.smart_capitalization ?? dictation.smart_capitalization`, `word_replacements[]`, and (if `mode.prompt.trim().length > 0 && !partial`) calls `complete("default", "dictation_cleanup", prompt, DictationCleanupSchema, config.dictation.cleanup_deadline_ms)`, falling back to pre-AI text on deadline/failure without penalizing provider health.
4. Delivery invokes `macos-helper paste --expected-pid <pinnedPid>` (or `--send` for `paste_and_send`). If `macos-helper paste` exits `2` (`secure_input`) or `3` (`focus_changed`), backend immediately invokes `macos-helper copy` so dictation is preserved on clipboard and emits `voice.hud_alert`.

---

## 4. `macos-helper` Swift Binary Contract (`packages/native/macos-helper.swift`)

All 7 subcommands emit JSON on stdout (`{ "ok": true, ... }` or `{ "ok": false, "reason": "..." }`) with deterministic exit codes (`0` success, `1` runtime error, `2` `secure_input`, `3` `focus_changed`):

1. `macos-helper --version` -> `{ "ok": true, "version": "1.0.0" }`
2. `macos-helper active-app` -> `{ "ok": true, "pid": 1234, "bundleId": "com.example.App" | null, "appName": "..." }`
3. `macos-helper paste --expected-pid <pid> [--send] [--restore-delay-ms 300] [--enter-delay-ms 100]` (UTF-8 from `stdin`):
   - Waits up to `150ms` for physical `Shift`/`Option`/`Control` keys to release.
   - Immediately checks `IsSecureEventInputEnabled()` (exit `2`) AND `NSWorkspace.shared.frontmostApplication?.processIdentifier == expectedPid` (exit `3`) **before** touching pasteboard or posting `Cmd+V`.
   - Snapshots raw `Data` for all `pasteboardItems` and types (recording whether empty).
   - Writes text with `org.nspasteboard.TransientType` and `org.nspasteboard.AutoGeneratedType`, captures `changeCount`, posts `kVK_ANSI_V` + `.maskCommand` via `CGEventSource(stateID: .privateState)`.
   - If `--send`, waits `--enter-delay-ms`, re-checks BOTH `IsSecureEventInputEnabled()` and `frontmostApplication?.processIdentifier == expectedPid` before posting `kVK_Return`.
   - After `--restore-delay-ms`, restores snapshot ONLY while `changeCount` still matches (calling `clearContents()` if originally empty, or restoring items with `TransientType`).
4. `macos-helper copy` (UTF-8 from `stdin`) -> sets general pasteboard string cleanly.
5. `macos-helper mic-in-use` -> enumerates CoreAudio devices, checks **`kAudioObjectPropertyScopeInput`** (`kAudioDevicePropertyStreamConfiguration` input channels > 0 AND `kAudioDevicePropertyDeviceIsRunningSomewhere == 1`) -> `{ "ok": true, "active": boolean }`. Output-only playback (music, TTS) returns `active: false`.
6. `macos-helper extract-text <absPath> [--max-chars 2000]` -> checks `PDFDocument` for `.pdf` and `NSAttributedString` (explicit `.officeOpenXML`/`.rtf` document types, avoiding remote HTML fetches) for `.docx`/`.rtf`, returning `{ "ok": true, "text": "..." }`.
7. `macos-helper open-settings <accessibility|microphone|screen-recording|login-items|automation|files-and-folders>` -> opens exact System Settings URL (`com.apple.LoginItems-Settings.extension` for login items, `Privacy_*` panes for TCC).
