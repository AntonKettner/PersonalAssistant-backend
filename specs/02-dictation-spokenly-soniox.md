# 02 — Dictation Engine (Spokenly Replacement & Soniox Real-Time API)

## 1. Spokenly (`2.18.11`) Feature Parity

| Feature | PersonalAssistant Design |
| --- | --- |
| Toggle dictation hotkey | Electron `globalShortcut` (`dictation.hotkey`, default `CommandOrControl+Shift+Space`; v1 is toggle-only, failed registration reported in Tray/Settings) |
| Floating HUD panel | Non-activating `type: 'panel'` window with live waveform + streaming Soniox interim/final text |
| Soniox real-time streaming STT | Backend WS client (`wss://stt-rt[.region].soniox.com/transcribe-websocket`) with `Authorization: Bearer <key>` upgrade header |
| Custom vocabulary & languages | `dictation.custom_terms[]` (`context.terms`) + `dictation.languages[]` (`language_hints`) |
| Modes & opt-in AI cleanup | `dictation.modes[]` (`verbatim` default for zero latency; cleanup runs only when `mode.prompt` is non-empty, capped by `cleanup_deadline_ms`) |
| Per-app automatic mode switching | Calls `macos-helper active-app` at start and matches `mode.apps[]` (`bundleId`) |
| Word replacements | Deterministic post-STT pass (`dictation.word_replacements[]`) |
| Output delivery & Maccy-safe paste | `paste_at_cursor`, `paste_and_send`, `copy_clipboard`, `voice_dispatch`; focus-checked transient pasteboard (`org.nspasteboard.TransientType`) |
| History & audio cues | SQLite `dictation_history` (searchable in History view) + `assets/start.wav` & `assets/end.wav` |

---

## 2. Soniox Real-Time WebSocket Client (`packages/backend/src/dictation/soniox.ts`)

1. **Endpoint & Auth:**
   - Regions: `us` (`wss://stt-rt.soniox.com/transcribe-websocket`), `eu` (`stt-rt.eu.soniox.com`), `jp` (`stt-rt.jp.soniox.com`), `in` (`stt-rt.in.soniox.com`).
   - Test-only override: `PA_TEST_SONIOX_WS_URL` (honored strictly when `PA_TEST_MODE=1` and hostname is loopback).
   - Opens WebSocket via Bun with upgrade header `Authorization: Bearer <soniox_api_key>`.
2. **Startup Config & PCM Pre-Buffering:**
   - Upon `open`, sends initial JSON frame:
     ```json
     {
       "model": "stt-rt-v6",
       "audio_format": "pcm_s16le",
       "sample_rate": 16000,
       "num_channels": 1,
       "language_hints": ["en", "de"],
       "enable_endpoint_detection": true,
       "context": { "terms": [] }
     }
     ```
     Effective `model` resolves `mode.stt_model ?? config.dictation.model`.
   - Buffers incoming binary PCM chunks in memory (capped at `5 MB`) while the Soniox socket connects (~300–800ms) so initial spoken words are never dropped.
3. **Token Parsing & Control-Token Filtering:**
   - Parses incoming `{ tokens?: [{ text, is_final }], finished?: boolean, error_code?, error_message? }`.
   - Filters out endpointing/finalization control tokens (`token.text === "<end>" || token.text === "<fin>"`).
   - Concatenates confirmed tokens (`is_final === true`) and trailing interim tokens (`is_final === false`) using `""` (Soniox embeds spacing inside token strings).
   - Broadcasts `{ type: "dictation.tokens", sessionId, finalText, interimText }` over SSE.
4. **End-of-Stream Protocol & Timeout Safety:**
   - Flushes any buffered PCM frames, then sends an **empty text frame (`ws.send("")`)** to signal end-of-audio (never an empty binary frame).
   - Waits up to `4000ms` for `{ finished: true }`.
   - If Soniox disconnects early or times out (`partial = true`), retains collected text, skips `paste_and_send` and `voice_dispatch`, copies text to clipboard instead, and emits a warning HUD/toast.

---

## 3. Session State Machine & Capture Pipeline (`packages/backend/src/dictation/session.ts`)

Single active session at a time (`idle` -> `recording` -> `finishing` -> `idle`):
- Pressing hotkey while `idle`:
  1. Abort any currently playing Talk-Back audio immediately.
  2. Play `start.wav` **before** activating microphone capture so the chime is never transcribed.
  3. Capture frontmost app via `macos-helper active-app` -> pin `{ pid, bundleId }` (`bundleId: string | null`) and select mode (`explicitModeId ?? appMatch ?? default_mode_id`).
  4. Show HUD panel; open renderer `new AudioContext({ sampleRate: 16000 })` + `AudioWorklet` (with `backgroundThrottling: false`), computing RMS level locally in renderer for the waveform and forwarding `Int16` PCM chunks over `MessagePort` -> Electron Main -> chunked HTTP POST `/api/dictation/sessions/:id/audio` over `pa.sock`.
- Pressing hotkey while `recording`: transitions to `finishing` and finalizes delivery.
- Pressing hotkey while `finishing`: ignored cleanly.
- Cancelling (`Esc` / HUD Cancel): sends `POST /api/dictation/sessions/:id/cancel`, closes Soniox socket without pasting, returns to `idle`.

### Post-Processing & Focus-Safe Delivery

1. Resolve `smart_spacing = mode.smart_spacing ?? config.dictation.smart_spacing` and `smart_capitalization = mode.smart_capitalization ?? config.dictation.smart_capitalization`.
2. Apply `dictation.word_replacements[]` deterministically.
3. If `mode.prompt.trim().length > 0` and `!partial`: call `complete("default", "dictation_cleanup", prompt, schema, config.dictation.cleanup_deadline_ms)`. On timeout or provider failure, fall back cleanly to pre-AI text without losing dictation.
4. **Delivery (`partial ? "copy_clipboard" : mode.output`):**
   - For `paste_at_cursor` / `paste_and_send`: re-query `macos-helper active-app`. If `current.pid !== pinned.pid` (user switched apps), fall back to `macos-helper copy` and emit a toast notification (`"Copied instead — active app changed"`). Same fallback triggers if `macos-helper paste` detects `IsSecureEventInputEnabled()` (password field).
   - For `voice_dispatch`: hands text directly to `VoiceDispatcher`.
   - Record result in `dictation_history` and emit `dictation.completed` SSE.

---

## 4. `macos-helper` Swift Binary Contract (`packages/native/macos-helper.swift`)

Single compiled arm64 binary with 7 deterministic CLI subcommands:

1. `macos-helper --version` -> `{ "version": "1.0.0" }`
2. `macos-helper active-app` -> `{ "pid": 1234, "bundleId": "com.example.App" | null, "appName": "..." }`
3. `macos-helper paste [--send] [--expected-pid <pid>] [--restore-delay-ms 300] [--enter-delay-ms 100]` (reads UTF-8 from `stdin`):
   - Rejects with exit code `2` + JSON `{ "ok": false, "reason": "secure_input" }` if `IsSecureEventInputEnabled()` is true.
   - Snapshots raw `Data` for every type across all `NSPasteboard.general.pasteboardItems` (and tracks initial emptiness).
   - Waits up to `150ms` for physical `Shift` / `Option` / `Control` modifier keys to release before posting events.
   - Writes text with `org.nspasteboard.TransientType` and `org.nspasteboard.AutoGeneratedType` so Maccy skips it; captures `changeCount`.
   - Posts `kVK_ANSI_V` + `.maskCommand` using `CGEventSource(stateID: .privateState)`.
   - If `--send`, waits `--enter-delay-ms` (default `100ms`), re-verifies frontmost PID matches target (if `--expected-pid <pid>` passed), then posts `kVK_Return`.
   - After `--restore-delay-ms` (default `300ms`), restores snapshot ONLY if `NSPasteboard.general.changeCount` still matches (calling `clearContents()` if clipboard was originally empty, or restoring raw items tagged `TransientType`).
4. `macos-helper copy` (reads UTF-8 from `stdin`) -> writes clipboard string without transient tag.
5. `macos-helper mic-in-use` -> queries CoreAudio `kAudioHardwarePropertyDevices` + `kAudioDevicePropertyDeviceIsRunningSomewhere` -> JSON `{ "active": boolean }`.
6. `macos-helper extract-text <absPath> [--max-chars 2000]` -> reads `.pdf` via Apple `PDFKit` (`PDFDocument`) or `.docx`/`.rtf` via `NSAttributedString`, capping output at `--max-chars` and returning JSON `{ "text": "..." }`.
7. `macos-helper open-settings <accessibility|microphone|screen-recording|login-items>` -> opens exact System Settings URL (`com.apple.LoginItems-Settings.extension` for login items, `com.apple.preference.security?Privacy_*` for TCC panes).
