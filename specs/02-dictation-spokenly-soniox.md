# 02 — Dictation Engine (Spokenly Replacement & Soniox Real-Time API)

> **Superseded for v1 by [07](./07-openwhispr-fork.md):** push-to-talk dictation and the HUD live in the OpenWhispr PA fork. §2 (Soniox protocol) remains the reference for the fork's Soniox client.

## 1. Spokenly (`2.18.11`) Feature Parity

| Feature | PersonalAssistant Design |
| --- | --- |
| Toggle dictation hotkey | Electron `globalShortcut` (`dictation.hotkey`, default `CommandOrControl+Shift+Space`; v1 is toggle-only, failed registration reported in Tray/Settings; global `Esc` registered **only** while `recording`) |
| Floating HUD panel | Non-activating `type: 'panel'` window with live waveform + streaming Soniox interim/final text |
| Soniox real-time streaming STT | Backend WS client (`wss://stt-rt[.region].soniox.com/transcribe-websocket`) with `Authorization: Bearer <key>` upgrade header |
| Custom vocabulary & languages | `dictation.custom_terms[]` (`context.terms`) + `dictation.languages[]` (`language_hints`) |
| Modes & opt-in AI cleanup | `dictation.modes[]` (`verbatim` default; cleanup runs when `mode.prompt` is non-empty, bounded by `cleanup_deadline_ms = 8000` with HUD `"Cleaning…"` indicator and hotkey raw escape) |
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
   - **Drain Handshake:** On stop, renderer stops `MediaStreamTrack`s and closes the audio `MessagePort` -> Main ends the chunked `/audio` stream -> `/stop` waits up to **`1000ms`** for stream drain + outgoing PCM queue completion -> sends **empty text frame (`ws.send("")`)** and waits up to `4000ms` for `{ finished: true }`.
   - On disconnect/timeout, marks `partial: true`, coerces delivery to `copy_clipboard` (never auto-executing `paste_and_send` or `voice_dispatch`), and emits `hud.alert`.

---

## 3. Session State Machine & Delivery (`packages/backend/src/dictation/session.ts`)

Single in-memory session (`idle` -> `recording` -> `finishing` -> `idle`):
1. Hotkey in `idle` calls `macos-helper active-app` -> pins `{ pid, bundleId }`, aborts any playing Talk-Back audio, plays `start.wav` **before** opening `getUserMedia`, registers temporary global `Esc`, reuses the HUD's warm `AudioContext({ sampleRate: 16000 })` + `AudioWorklet`, and acquires a fresh `getUserMedia` mic stream.
2. Hotkey in `recording` stops `MediaStreamTrack`s and transitions to `finishing`. Hotkey pressed during **`finishing`** immediately cancels pending AI cleanup and delivers the pre-AI formatted text cleanly. `Esc` / Cancel stops `MediaStreamTrack`s, posts `/cancel`, and discards without pasting or inserting into `dictation_history`.
3. Post-processing applies `mode.smart_spacing ?? dictation.smart_spacing`, `mode.smart_capitalization ?? dictation.smart_capitalization`, `word_replacements[]`, and (if `mode.prompt.trim().length > 0 && !partial`) calls `complete("dictation_cleanup", prompt, DictationCleanupSchema, config.dictation.cleanup_deadline_ms)`, falling back to pre-AI text on deadline/failure without penalizing cooldown on timeout.
4. Delivery invokes `macos-helper paste --expected-pid <pinnedPid>` (or `--send` for `paste_and_send`):
   - Exit `0`: delivered as configured (`paste_at_cursor` or `paste_and_send`).
   - Exit `2` (`secure_input`) or `3` (`focus_changed`) before `Cmd+V`: backend calls `macos-helper copy`, records `deliveredOutput: "copy_clipboard"`, and emits `hud.alert`.
   - Exit `4` (`send_aborted_after_paste`): `Cmd+V` already pasted and clipboard was restored cleanly, so backend records `deliveredOutput: "paste_at_cursor"`, emits `hud.alert`, and does **not** overwrite clipboard via `macos-helper copy`.

---

## 4. `macos-helper` Swift Binary Contract (`packages/native/macos-helper.swift`)

All 7 subcommands emit JSON on stdout with deterministic exit codes (`0` success, `1` runtime error, `2` `secure_input`, `3` `focus_changed`, `4` `send_aborted_after_paste`):

1. `macos-helper --version` -> `{ "ok": true, "version": "1.0.0" }`
2. `macos-helper active-app` -> `{ "ok": true, "pid": 1234, "bundleId": "com.example.App" | null, "appName": "..." }`
3. `macos-helper paste --expected-pid <pid> [--send] [--restore-delay-ms 300] [--enter-delay-ms 100]` (UTF-8 from `stdin`):
   - Waits up to `150ms` for physical `Shift`/`Option`/`Control` keys to release.
   - Immediately checks `IsSecureEventInputEnabled()` (exit `2`) AND `frontmostApplication?.processIdentifier == expectedPid` (exit `3`) before touching pasteboard.
   - Snapshots pasteboard items/types (and `defer`-restores original items cleanly whenever `changeCount` matches at exit).
   - Writes text with `org.nspasteboard.TransientType` and `org.nspasteboard.AutoGeneratedType`, captures `changeCount`, posts `kVK_ANSI_V` + `.maskCommand` via `CGEventSource(stateID: .privateState)`.
   - If `--send`, waits `--enter-delay-ms`, re-checks both Secure Input and `expectedPid` — if either changed, waits remaining `--restore-delay-ms` to let `defer` restore clipboard and exits **`4`** (`send_aborted_after_paste`); otherwise posts `kVK_Return`.
4. `macos-helper copy` (UTF-8 from `stdin`) -> sets general pasteboard string cleanly.
5. `macos-helper mic-in-use` -> enumerates **`kAudioHardwarePropertyProcessObjectList`** checking **`kAudioProcessPropertyIsRunningInput`** (excluding PA PIDs) -> `{ "ok": true, "activeBundleIds": string[] }`. Output-only playback on duplex devices never reports active input.
6. `macos-helper extract-text <absPath> [--max-chars 2000]` -> extracts `.pdf` text using `PDFDocument` (`<= 25 MB`, `3s` timeout) -> `{ "ok": true, "text": "..." }`.
7. `macos-helper open-settings <accessibility|microphone|screen-recording|login-items|automation|files-and-folders>` -> opens exact macOS System Settings pane.
