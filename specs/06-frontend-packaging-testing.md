# 06 — Frontend UX, Electron Shell, Packaging (.app/.dmg) & Testing

## 1. Frontend Architecture (5 Focused Views + 2 Floating Panels)

Built with **React 19 + TypeScript (strict, zero `any`) + Tailwind CSS v4 + Lucide icons**, served from Electron's privileged custom origin `app://personalassistant/` (`contextIsolation: true`, `nodeIntegration: false`, typed `window.pa` Preload API + bounded `MessagePort` for audio PCM).

### Main Window (`app://personalassistant/#/`) — 5 Views

1. **Inbox** *(Unified Action Queue + 3-Step First-Run Onboarding)*
   - First-run onboarding card (shown until completed): Step 1 macOS Permissions, Step 2 Soniox API Key + Off-Device Consent Opt-Ins (`OpenWhispr`, `Downloads`), Step 3 Test Dictation.
   - Unified actionable queue combining:
     - **Meeting Triage Cards** (`Attach` existing route or `New Project` with folder/git toggle + summary)
     - **Download Suggestions** (`Copy`, `Move`, `Deny` + confidence & `WhereFroms` reason)
     - **Deferred Talk-Backs** (`Listen`, `Dismiss`)
2. **History** *(Dictation + Meetings)*
   - Searchable timeline of **Dictations** (raw vs processed text, mode, active app, copy button) and **Meetings** (processed notes with Summary, Timeline, `Task Updates Applied` diff, Re-sync button, plus historical `preexisting` OpenWhispr notes with on-demand Import).
3. **Dictation** *(Spokenly Replacement)*
   - Soniox Region (`us`/`eu`/`jp`/`in`), Model (`stt-rt-v6`), Languages, Custom Terms chips, Microphone picker (`enumerateDevices`), Global Hotkey status, **Modes** editor (`id`, `name`, `prompt`, `output`, optional `stt_model`/`smart_spacing`/`smart_capitalization`, per-app `bundleIds`), Word Replacements table, and inline **Test Dictation** box.
4. **Projects** *(`routes.yaml` Editor)*
   - Create/edit routes (`id`, `root_path`, `people`, `keywords`, `domains`, `tags`, `download_subdirs`, `instructions`, `t3_project_hint`), showing live `resolveSafePath` and `git check-ignore` validation badges and enforcing `If-Match` ETag (`409` conflict prompt on external edit).
5. **Settings** *(System, Failover, Voice, Diagnostics)*
   - **Startup & Tray:** **Auto-start on boot** (`open_at_login`, default `true`), Show in Dock (`show_in_dock`, calls `app.dock.show()` / `app.dock.hide()` cleanly while keeping open windows visible), Sound Cues.
   - **macOS Permissions:** Live status queried directly from **Electron Main** (`systemPreferences.getMediaAccessStatus('microphone' | 'screen')`, `systemPreferences.isTrustedAccessibilityClient(false)`) + `Open System Settings` deep links (plus note on `Terminal.app` TCC permissions for interactive Computer Use).
   - **Keychain Vault (`safeStorage`):** Write-only masked inputs for `Soniox API Key`, `ElevenLabs API Key`, `T3 Webhook URL` & `T3 Webhook Secret`, handling Keychain unavailability with a clear banner.
   - **Providers & Failover:** Role chains (`roles.default: [google, anthropic, codex]`, `roles.private_content: [anthropic, codex]`), cooldown settings, live `provider_health` status badges, and Reset button.
   - **Voice & Talk-Back:** Talk-Back mode (`speak`/`toast`/`off`), Claude Stop Hook mode (`toast`/`speak`/`off`), TTS provider (`macos_say`/`elevenlabs`), `mute_during_calls` toggle, Voice hotkey, and `Install CLI Symlink` (`~/.local/bin/pa`) + `pa doctor` diagnostics + sanitized log export.

### Floating HUD Panel (`/#/hud`) & Floating Action Toast (`/#/toast`)

- Both windows use macOS **`type: 'panel'`**, **`acceptsFirstMouse: true`**, `transparent: true`, `frame: false`, `webPreferences: { backgroundThrottling: false }`, `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`, and `setAlwaysOnTop(true, 'screen-saver')`.
- **HUD Panel** keeps `AudioContext({ sampleRate: 16000 })` + `AudioWorklet` warm inside the persistent panel (opening mic only during `recording`), renders live waveform from local RMS, active mode chip, streaming Soniox final + interim tokens, and `[Cancel]`/`[Done]` buttons.
- **Action Toast** renders the latest actionable **Inbox** item (`Download`, `Triage`, or `Deferred Talk-Back`) in the top-right corner with direct clickable buttons.

---

## 2. Electron Main Process & macOS Runtime Realities

1. **Privileged `app://` Origin & IPC Boundaries:**
   - Registers `protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true } }])` before `app.whenReady()`.
   - Serves bundled `dist/renderer` (or Vite dev URL in dev) over `app://personalassistant/`, fixing both Chromium `AudioWorklet` secure-context rules and loopback CORS without `file://` hacks.
   - Preload validates `event.senderFrame === mainWindow.webContents.mainFrame` and restricts every IPC channel to explicit Zod-validated operations (`window.pa.*`); audio chunks stream over a dedicated Electron `MessagePort` directly to Main -> `pa.sock`.
2. **Backend Lifecycle & Login Item:**
   - Resolves compiled `Contents/Resources/bin/pa-backend` (or `bun` dev entrypoint), reads decrypted Keychain secrets (`secrets.enc` / `secrets.dev.enc`) via `safeStorage`, spawns `pa-backend`, reads `{"socket","pid"}` on stdout, syncs secrets over `pa.sock` (`POST /internal/secrets/sync`), and closes `stdin` cleanly on `before-quit` (with bounded backoff restart up to 3 attempts on unexpected crash).
   - Applies `app.setLoginItemSettings({ openAtLogin: config.app.open_at_login })` **only** when `app.isPackaged && !process.env.PA_TEST_MODE`.
   - `app.setAboutPanelOptions` + Tray badge showing active provider (`Google` vs `Failover: Opus 5.5`), Inbox count, Dictation toggle, Mute toggle, Open Settings, Quit.
3. **`Info.plist` & Inside-Out Signing (`scripts/build-dmg.ts`):**
   - `Info.plist` includes `NSMicrophoneUsageDescription`, `NSDownloadsFolderUsageDescription`, `NSAppleEventsUsageDescription`, `NSScreenCaptureUsageDescription`, `LSUIElement: true`, `CFBundleIdentifier: "com.personalassistant.desktop"`.
   - Assets built by `scripts/generate-assets.ts` (`assets/icon.icns` via `iconutil`, `assets/start.wav`, `assets/end.wav`).
   - `macos-helper.swift` compiled with `swiftc -O -target arm64-apple-macos14.0`; `pa-backend` and `pa` compiled with `bun build --compile --target=bun-darwin-arm64` (using **inline TypeScript SQL migrations** and resolving `assets/*.wav` via `PA_RESOURCES_DIR` / `process.resourcesPath`).
   - **Signing (No `--deep`):** Sign nested binaries (`macos-helper`, `pa-backend`, `pa`, Electron helper bundles/frameworks) individually from inside out using `PA_CODESIGN_IDENTITY` (local self-signed cert `"PersonalAssistant Dev"` or Developer ID, falling back to `-` ad-hoc with explicit Keychain/TCC reset notice), then sign `PersonalAssistant.app`. Package compressed `dist/PersonalAssistant-1.0.0-arm64.dmg` via `hdiutil create -format UDZO`. *(Public distribution requires Developer ID + Apple notarization via `notarytool`.)*

---

## 3. Complete Verification Matrix (v1.0)

1. **Static & Unit/Integration Suite (`bun run typecheck && bun test`):**
   - Config/route schemas (empty `{ version: 1 }` boot, cross-field checks, serialized ETag `409`), `resolveSafePath` (symlink/dangling/APFS case checks), `assertRawPathGitSafe` (`ls-files` + `check-ignore`), `buildProviderEnv` secret stripping.
   - `ProviderFailoverChain` (Google `429` -> Anthropic Opus 5.5 first -> Codex, SQLite `cooldown_until` persistence, prose-free error classification, `deadlineMs` clamping).
   - **Mock Soniox WS Server:** verifies `Authorization: Bearer` header, rejects legacy JSON key, buffers initial PCM, filters `<end>`/`<fin>`, concatenates with `""`, verifies empty **text** frame `""` termination, and verifies `partial: true` suppression of `paste_and_send`/`voice_dispatch`.
   - OpenWhispr WAL synthetic fixture (`preexisting` seeding, per-poll close, `(space_id, account_id, folder_id)` scoping, Stop quiet window + `mic-in-use`, in-flight hash race, JSON-out synthesis applied by Bun with `<!-- pa:note:<id> -->` replacement & audit diff).
   - Downloads (hash-free seeding, symlink rejection, Swift `extract-text` PDF/DOCX test, `>= 0.75` noise gate, collision-safe `O_EXCL` Copy/Move/Deny).
   - Voice Dispatch & Talk-Back (EN/DE prefix routing, `kv_state` ID `computer-use` non-injection, `PA_TALKBACK_SUPPRESS=1` & `stop_hook_active`, `say` stdin pipe, active `mic-in-use` deferral to `[Listen]`).
2. **Swift Helper Verification:** Execute compiled `macos-helper --version`, `macos-helper active-app`, `macos-helper mic-in-use`, and `macos-helper extract-text` against sample PDF/DOCX fixtures.
3. **Opt-In Live Contract Probes (`PA_LIVE_SONIOX=1`, `PA_LIVE_PROVIDERS=1`):** `pa doctor --live` sends a 2s WAV to real Soniox WS and runs one JSON-schema call per enabled CLI (`agy`, `claude`, `codex`) when credentials are present.
4. **Electron & Frontend E2E Verification:** Run Playwright against real Electron/preload (`PA_TEST_MODE=1`) covering all 5 views + HUD + Floating Toast with zero console/page errors.
5. **DMG Mount & Post-Sign Smoke Test:** Mount `dist/PersonalAssistant-1.0.0-arm64.dmg` read-only via `hdiutil attach`, verify `Info.plist` keys, `codesign --verify --strict`, and execute embedded post-sign `macos-helper --version`, `pa --help`, and `PA_TEST_MODE=1` `pa-backend` startup over `pa.sock`, then `hdiutil detach`.
6. **Manual macOS QA Checklist:** First-launch onboarding, Accessibility/Mic permission grants, Login Items verification, live Soniox dictation + Maccy paste preservation, and clickable Toast Copy/Move/Deny.
