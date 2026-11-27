# 06 — Frontend UX, Electron Shell, Packaging (.app/.dmg) & Testing

## 1. Frontend Architecture (5 Focused Views + 2 Floating Panels)

Built with **React 19 + TypeScript (strict, zero `any`) + Tailwind CSS v4 + Lucide icons**, served from Electron's privileged origin `app://personalassistant/` (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`, strict CSP).

### Main Window (`app://personalassistant/#/`) — 5 Views

1. **Inbox** *(Unified Action Queue + 3-Step First-Run Onboarding)*
   - First-run onboarding banner/wizard (persisted via `POST /api/onboarding/complete`): Step 1 macOS Permissions, Step 2 Soniox Key + Consent Opt-Ins (`OpenWhispr`, `Downloads`), Step 3 Test Dictation.
   - Unified actionable cards: **Meeting Triage** (`Attach` or `New Project` or `Dismiss`), **Download Suggestions** (`Copy`, `Move`, `Deny`), and **Deferred Talk-Backs** (`Listen`, `Dismiss`).
2. **History** *(Dictation + Meetings)*
   - Searchable history (`GET /api/history?q=&type=`) covering **Dictations** (raw vs processed, mode, active app, copy button) and **Meetings** (Summary, Timeline, `Task Updates Applied` diff, Re-sync button, plus `preexisting` OpenWhispr notes with on-demand Import).
3. **Dictation** *(Spokenly Replacement)*
   - Soniox Region (`us`/`eu`/`jp`/`in`), Model (`stt-rt-v6`), Languages, Custom Terms, Microphone selector (`enumerateDevices`), Global Hotkey status, **Modes** CRUD editor (`id`, `name`, `prompt`, `output`, optional `stt_model`/`smart_spacing`/`smart_capitalization`, per-app `apps[]`), Word Replacements, and inline **Test Dictation** box (`POST /api/dictation/test-text`).
4. **Projects** *(`routes.yaml` Editor)*
   - Create/edit routes showing live `resolveSafePath` and `assertRawPathGitSafe` validation badges, enforcing `If-Match` ETag (`409` conflict handling).
5. **Settings** *(System, Vault, Providers, Voice, Diagnostics)*
   - **Startup & Tray:** Auto-start at user login (`open_at_login`, default `true`), Show in Dock (`show_in_dock`, cleanly toggles `app.dock.show()`/`hide()` while preserving open windows), Sound Cues.
   - **macOS Permissions (Owned by Electron Main via `window.pa.system`):** Live status via `systemPreferences.getMediaAccessStatus('microphone' | 'screen')` + `systemPreferences.isTrustedAccessibilityClient(false)` + deep-link buttons to System Settings (plus note on `Terminal.app` TCC permissions for Computer Use).
   - **Keychain Vault (`safeStorage`):** Masked configured status + write-only inputs (`Soniox API Key`, `ElevenLabs API Key`, `T3 Webhook URL` & `T3 Webhook Secret`) with Keychain-unavailable warning banner.
   - **Providers & Failover:** Role chains (`default`: `[google, anthropic, codex]`, `untrusted_content`: `[anthropic]`), cooldown settings, live `provider_health` badges, and Reset button.
   - **Voice & Talk-Back:** Talk-Back `mode` & `hook_mode`, TTS provider, `mute_during_calls`, Voice hotkey, `Install CLI Symlink` (`~/.local/bin/pa`), `pa doctor`, and sanitized log export.

### Floating HUD (`/#/hud`) & Floating Action Toast (`/#/toast`)

- Both use macOS **`type: 'panel'`**, **`acceptsFirstMouse: true`**, `transparent: true`, `frame: false`, `webPreferences: { sandbox: true, backgroundThrottling: false }`, `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`, and `setAlwaysOnTop(true, 'screen-saver')`.
- **HUD** keeps `AudioContext({ sampleRate: 16000 })` + `AudioWorklet` warm inside the panel, streams `Int16` PCM over a Main-bound `MessagePort`, displays waveform + streaming Soniox final/interim tokens, and exposes `[Cancel]`/`[Done]`.
- **Toast** renders the latest actionable **Inbox** item in the top-right with clickable buttons.

---

## 2. Electron Main Security, Lifecycle & Packaging (`scripts/build-dmg.ts`)

1. **Main-Side IPC Sender & Navigation Policy:**
   - Registers `protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }])` before `app.whenReady()`.
   - Denies `will-navigate` (except same-origin `app://` / dev URL) and denies all `setWindowOpenHandler` popups.
   - **Main `assertSender(event, allowedRole)`** inspects `event.senderFrame`: rejects non-top-level frames and verifies exact origin (`app://personalassistant` or dev origin):
     - `mainWindow`: all IPC channels (including config, routes, secrets, settings)
     - `hudWindow`: dictation state/stop/cancel + audio `MessagePort` only
     - `toastWindow`: inbox resolve/play/dismiss/open-inbox actions only
2. **Backend Supervision & Login Items:**
   - Spawns `pa-backend`, passes decrypted Keychain secrets over `pa-backend` stdin pipe, restarts up to 3 times on unexpected crash, and closes stdin on `before-quit`.
   - Applies `app.setLoginItemSettings({ openAtLogin: config.app.open_at_login })` strictly when `app.isPackaged && !process.env.PA_TEST_MODE`.
   - Menu bar Tray always displays active provider / failover status and Inbox badge.
3. **`Info.plist`, Signing & DMG (`scripts/generate-assets.ts` + `scripts/build-dmg.ts`):**
   - `Info.plist` sets `LSUIElement: true`, `CFBundleIdentifier: "com.personalassistant.desktop"`, `NSMicrophoneUsageDescription`, `NSDownloadsFolderUsageDescription`, `NSAppleEventsUsageDescription`, `NSAccessibilityUsageDescription`, `NSScreenCaptureUsageDescription`.
   - Compiles `macos-helper.swift` (`swiftc -O -target arm64-apple-macos14.0`), `pa-backend` & `pa` (`bun build --compile --target=bun-darwin-arm64` using inline SQL migrations + `PA_RESOURCES_DIR`), Vite renderer, and Electron main/preload via `@electron/packager`.
   - **Inside-Out Signing (No `--deep`):** Uses `PA_CODESIGN_IDENTITY` (local `"PersonalAssistant Dev"` cert or Developer ID, falling back to `-` ad-hoc for dev builds) with `com.apple.security.cs.allow-jit` entitlement on Bun/Electron executables where hardened runtime is enabled; signs inner binaries/helpers first, then `PersonalAssistant.app`. Creates `dist/PersonalAssistant-1.0.0-arm64.dmg` via `hdiutil create -format UDZO`. *(Note: Login Items & Keychain persist reliably when installed into `/Applications` under a stable signing identity.)*

---

## 3. Complete Verification Matrix (v1.0)

1. **Compiled Contract & Unit/Integration Suite (`bun run typecheck && bun test`):**
   - `packages/shared/test/contracts.test.ts`: `{ version: 1 }` minimal boot, YAML round-trip, tool-free `untrusted_content` enforcement, SQLite migrations & resting-state `CHECK` constraints.
   - Safety & state: `resolveSafePath` (symlinks/APFS case), `assertRawPathGitSafe` (`ls-files` + `check-ignore` + nested worktrees), serialized `routes.yaml` mutex + ETag `409`, env allowlist stripping.
   - Failover: Google quota -> Anthropic Opus 5.5 first -> Codex, SQLite `cooldown_until`, prose-free error classification, caller `deadlineMs` never triggering cooldown.
   - Mock Soniox WS: `Authorization: Bearer` header, PCM startup buffering, `<end>`/`<fin>` filtering, `""` empty **text** frame after drain, `partial: true` safety suppression.
   - OpenWhispr synthetic WAL DB, Downloads extraction/noise gate/collision-safe Copy/Move/Deny, Voice Dispatch & Talk-Back (`PA_TALKBACK_SUPPRESS=1`, `stop_hook_active`, input-scope `mic-in-use` guard), and all `pa.sock` HTTP/SSE routes.
2. **Swift Helper Verification:** Run compiled `macos-helper` (`--version`, `active-app`, `mic-in-use`, `extract-text` on PDF/DOCX/25MB limit).
3. **Opt-In Live Contract Smoke Probes:** `pa doctor --live` (interactive) and `PA_LIVE_SONIOX=1` / `PA_LIVE_PROVIDERS=1` test probes sending a 2s WAV to Soniox and one JSON-schema call per enabled CLI.
4. **Electron & UI Verification:** Playwright Electron suite against real preload + IPC (`PA_TEST_MODE=1`) covering all 5 views + HUD + Floating Toast with zero console/page errors.
5. **DMG Mount & Post-Sign Smoke Test:** Mount `dist/PersonalAssistant-1.0.0-arm64.dmg` read-only via `hdiutil attach`, verify `Info.plist`, `codesign --verify --strict`, post-sign `macos-helper --version`, `pa --help`, and `PA_TEST_MODE=1` `pa-backend` over `pa.sock`, then `hdiutil detach`.
6. **Manual macOS QA Checklist:** Onboarding permissions, Login Items after `/Applications` drag, live Soniox dictation + Maccy preservation, and clickable Toast Copy/Move/Deny.
