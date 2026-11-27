# 02 — Dictation Engine (Spokenly 2.18.11 Replacement & Soniox Real-Time API)

## 1. Feature Parity Goals

PersonalAssistant replaces **Spokenly (`2.18.11`)** completely inside the desktop app with direct **Soniox real-time streaming** support:

| Spokenly Feature | PersonalAssistant Implementation |
| --- | --- |
| Global start/stop dictation hotkey | Electron `globalShortcut` (`dictation.hotkey`, default `CommandOrControl+Shift+Space`) + Tray toggle |
| Floating dictation HUD | Frameless transparent always-on-top Pill window with live waveform + interim/final Soniox tokens |
| Soniox real-time streaming STT + regions | Server-side WS proxy (`wss://stt-rt[.region].soniox.com/transcribe-websocket`) with `Authorization: Bearer` handshake |
| Dynamic Soniox model discovery | `GET /api/dictation/models` querying `https://api[.region].soniox.com/v1/models` with safe fallback catalog |
| Custom vocabulary / boosting | `dictation.custom_terms[]` sent via Soniox `context.terms` |
| Multi-language hints | `dictation.languages[]` sent via Soniox `language_hints` |
| Modes & AI prompt cleanup | `dictation.modes[]` presets (`Verbatim`, `Clean Prose`, `Email / Message`, `Code & Technical`, `Translate`, `Assistant Command`) processed via `ProviderFailoverChain` |
| Per-app automatic mode switching | Queries `macos-helper active-app` on dictation start and auto-selects mode matching `app_bundle_ids[]` |
| Word replacements | Deterministic pre-delivery replacement pass (`dictation.word_replacements[]`) |
| Output delivery modes | `paste_at_cursor`, `paste_and_send`, `copy_clipboard`, `history_only`, `voice_dispatch` |
| Maccy-safe transient paste | `macos-helper paste` writes `org.nspasteboard.TransientType`, posts `Cmd+V` (+ Enter), restores prior pasteboard |
| Dictation history & word stats | SQLite `dictation_history` + `/api/dictation/history` + `/api/dictation/stats` |
| Audio cues & mic device selection | `assets/start.wav`, `assets/end.wav`, renderer `enumerateDevices()` mic selector |

---

## 2. Soniox Real-Time WebSocket Client (`packages/backend/src/dictation/soniox.ts`)

### Endpoints & Authentication (Strict Protocol Compliance)

- Regional WebSocket URL builder:
  - `us` -> `wss://stt-rt.soniox.com/transcribe-websocket`
  - `eu` -> `wss://stt-rt.eu.soniox.com/transcribe-websocket`
  - `jp` -> `wss://stt-rt.jp.soniox.com/transcribe-websocket`
  - `in` -> `wss://stt-rt.in.soniox.com/transcribe-websocket`
  - (`dictation.ws_url_override` overrides in automated tests against local mock WS server.)
- **Authentication:** Pass `Authorization: Bearer <soniox_api_key>` in the **WebSocket HTTP upgrade headers** (never in the JSON config body, which Soniox deprecated). Because Bun runs the WebSocket client in the backend, `soniox_api_key` never enters the Electron renderer.
- **Initial Config Frame:** Immediately upon `open`, send JSON:
  ```json
  {
    "model": "stt-rt-v6",
    "audio_format": "pcm_s16le",
    "sample_rate": 16000,
    "num_channels": 1,
    "language_hints": ["en", "de"],
    "enable_endpoint_detection": true,
    "context": {
      "terms": ["PersonalAssistant", "Soniox"]
    }
  }
  ```

### Streaming & Token Accumulation

1. **Audio Capture (Renderer -> Backend WS `/ws/dictation`):**
   - Electron HUD opens `navigator.mediaDevices.getUserMedia({ audio: { deviceId, channelCount: 1, echoCancellation: true, noiseSuppression: true } })`.
   - An `AudioWorkletNode` downsamples input frames cleanly to `16,000 Hz` mono signed 16-bit PCM (`Int16Array` little-endian) and sends binary chunks (~100ms / 3,200 bytes) plus RMS level values (`0..1`) over `/ws/dictation` to the backend.
   - Backend forwards each binary PCM chunk immediately to the active Soniox WebSocket.
2. **Incoming Soniox Frames:**
   - Parse `{ tokens?: SonioxToken[], finished?: boolean, error_code?: number, error_message?: string }`.
   - Each `SonioxToken` has `{ text: string, is_final: boolean }`.
   - Maintain `confirmedTokens: string[]`; append tokens where `is_final === true`; collect trailing `is_final === false` tokens into `interimText`.
   - Emit `{ type: "dictation.tokens", sessionId, finalText, interimText }` on SSE/WS so the Floating HUD updates live word-by-word.
3. **Clean Stop & Flush:**
   - On stop command, send empty binary frame (`new Uint8Array(0)`) to signal end-of-audio to Soniox, wait up to `4000ms` for `{ finished: true }` (or remaining final tokens), then compute `rawText = (confirmedText + interimText).trim()`.
   - If Soniox errors or times out while `fallback_provider !== "none"`, record the partial text/error and run fallback transcription (`apple_speech` via `macos-helper` or test `mock` fallback) so dictation fails gracefully rather than dropping audio silently.

---

## 3. Post-Processing Pipeline & Delivery (`packages/backend/src/dictation/modes.ts` & `session.ts`)

```text
Raw Soniox Text
   │
   ▼ 1. Smart Spacing & Capitalization (if mode.smart_spacing / smart_capitalization)
   │
   ▼ 2. Deterministic Word Replacements (dictation.word_replacements[])
   │
   ▼ 3. AI Cleanup (if mode.ai_cleanup === true && mode.system_prompt non-empty)
   │    Runs via ProviderFailoverChain (taskRole: "dictation_cleanup", falls back gracefully to pre-AI text on error)
   │
   ▼ 4. Output Delivery (mode.output_mode):
        ├── "paste_at_cursor" -> macos-helper paste --send=false
        ├── "paste_and_send"  -> macos-helper paste --send=true
        ├── "copy_clipboard"  -> macos-helper copy (pbcopy transient-free intentional copy)
        ├── "voice_dispatch"  -> routes text straight into VoiceDispatcher
        └── "history_only"    -> saved to dictation_history only
```

### Auto-Mode Switching by Active App

When dictation starts (unless user pinned an explicit mode in the UI/request):
1. Call `macos-helper active-app` -> `{ bundleId, appName }`.
2. Scan `config.dictation.modes` for the first mode whose `app_bundle_ids` includes `bundleId`.
3. Fall back to `config.dictation.default_mode_id`.
4. Also support in-app `POST /api/dictation/test-text` (or `/api/dictation/sessions/:id/finish`) so every post-processing rule, word replacement, AI cleanup mode, failover behavior, and history stat can be exercised deterministically via UI and automated tests.

---

## 4. `macos-helper` Native Paste Contract

`packages/native/macos-helper.swift` implements:
- `macos-helper active-app` -> JSON `{ "bundleId": "...", "appName": "..." }`
- `macos-helper paste [--send]` (reads UTF-8 text from `stdin`):
  1. Snapshot existing `NSPasteboard.general` items/types.
  2. Clear pasteboard and write `{ NSPasteboard.PasteboardType.string: text, "org.nspasteboard.TransientType": "1", "org.nspasteboard.AutoGeneratedType": "1" }`.
  3. Post `CGEvent` keyDown + keyUp for `kVK_ANSI_V` with `.maskCommand`.
  4. If `--send`, wait `30ms` and post `kVK_Return` keyDown + keyUp.
  5. After `150ms`, restore snapshot items along with `"org.nspasteboard.TransientType": "1"` so clipboard managers like Maccy never pollute clipboard history.
- `macos-helper copy` (reads UTF-8 text from `stdin`): sets `NSPasteboard.general` string directly without transient tag (intended user copy).
- `macos-helper permissions` -> JSON `{ "accessibility": bool, "microphone": "authorized"|"denied"|"not_determined", "screen_recording": bool }`.
- `macos-helper open-settings <accessibility|microphone|screen-recording|login-items>` -> opens the exact `x-apple.systempreferences:com.apple.preference.security?...` URL.
