# 06 — Frontend UX, Electron Shell, Packaging (.app/.dmg) & Testing

## 1. Frontend Architecture (5 Focused Views + 2 Floating Panels)

Built with **React 19 + TypeScript (strict, zero `any`) + Tailwind CSS v4 + Lucide icons**, served from Electron's privileged origin `app://personalassistant/` (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`). **Security Invariant:** All Markdown rendering in Notes, Timeline, History, and Inbox cards escapes HTML with raw HTML disabled, enforced alongside pinned CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data:`).

### Main Window (`app://personalassistant/#/`) — 5 Views

1. **Inbox** *(Unified Action Queue + 3-Step First-Run Onboarding)*
   - First-run onboarding wizard (`POST /api/onboarding/complete` -> `kv_state('onboarding_completed')`): Step 1 macOS Permissions, Step 2 Soniox Key + explicit cloud disclosure (`Dictation cleanup` modes, `OpenWhispr`, `Downloads`), Step 3 Test Dictation.
   - Unified actionable cards: **Meeting Triage** (`Attach`, `New Project`, `Dismiss`), **Download Suggestions** (`Copy`, `Move`, `Deny`), and **Deferred Talk-Backs** (`Listen`, `Dismiss`).
2. **History** *(Dictation + Meetings)*
   - Searchable history (`GET /api/history?q=&type=`) covering **Dictations** (raw vs processed, mode, active app, copy button) and **Meetings** (sanitized Summary, Timeline, `Task Updates Applied` diff table, Re-sync button, plus `preexisting` OpenWhispr notes with on-demand Import).
3. **Dictation** *(Spokenly Replacement)*
   - Soniox Region (`us`/`eu`/`jp`/`in`), Model (`stt-rt-v6`), Languages, Custom Terms, Microphone selector (`enumerateDevices`), Global Hotkey status, **Modes** CRUD editor (`id`, `name`, `prompt`, `output`, optional `stt_model`/`smart_spacing`/`smart_capitalization`, per-app `apps[]`), Word Replacements, and inline **Test Dictation** box (`POST /api/dictation/test-text`).
4. **Projects** *(`routes.yaml` Editor)*
   - Create/edit routes showing live `resolveSafePath` and `assertRawPathGitSafe` validation badges, enforcing `If-Match` ETag (`409` conflict handling).
5. **Settings** *(System, Vault, Providers, Voice, Diagnostics)*
   - **Startup & Tray:** Auto-start at user login (`open_at_login`, default `true`), Show in Dock (`show_in_dock`, cleanly toggles `app.dock.show()`/`hide()` while preserving open windows), Sound Cues.
   - **macOS Permissions (Owned by Electron Main via `window.pa.system`):** Live status via `systemPreferences.getMediaAccessStatus('microphone' | 'screen')` + `systemPreferences.isTrustedAccessibilityClient(false)` + deep-link buttons to System Settings (plus note on `Terminal.app` TCC permissions for Computer Use).
   - **Keychain Vault (`safeStorage`):** Masked configured status + write-only inputs (`Soniox API Key`, `ElevenLabs API Key`, `T3 Webhook URL` & `T3 Webhook Secret`) with Keychain-unavailable banner when `!vault_available`.
   - **Providers & Failover:** Ordered `providers.chain` (`[google, anthropic, codex]`), read-only derived untrusted providers (`TOOL_FREE_PROVIDERS`), cooldown settings, live `provider_health` badges, and Reset button.
   - **Voice & Talk-Back:** `talkback.pipeline` & `talkback.hooks`, TTS provider, `mute_during_calls`, Voice hotkey, `Install CLI & Stop Hook` (`~/.local/bin/pa` + `~/.claude/settings.json`), offline `GET /api/doctor` + live `POST /api/doctor/live`, and sanitized log export.

### Floating HUD (`/#/hud`) & Floating Action Toast (`/#/toast`)

- Both use macOS **`type: 'panel'`**, **`acceptsFirstMouse: true`**, `transparent: true`, `frame: false`, `webPreferences: { sandbox: true, backgroundThrottling: false }`, `setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })`, and `setAlwaysOnTop(true, 'screen-saver')`.
- **HUD** keeps `AudioContext({ sampleRate: 16000 })` + `AudioWorklet` warm across sessions, acquires a fresh `getUserMedia` mic stream per session and calls `.stop()` on all `MediaStreamTrack`s on stop or cancel, streams `Int16` PCM over a Main-bound `MessagePort`, displays waveform + streaming tokens + `"Cleaning…"` indicator, and exposes `[Cancel]`/`[Done]`.
- **Toast** renders the latest actionable **Inbox** item in the top-right with clickable buttons.

---

## 2. Electron Main Security, Lifecycle & Packaging (`scripts/build-dmg.ts`)

1. **Main-Side IPC Sender & Navigation Policy:**
   - Registers privileged `app://` scheme before `app.whenReady()`.
   - Denies `will-navigate` outside same-origin `app://` (or dev URL) and denies all `setWindowOpenHandler` popups.
   - **Main `assertSender(event, allowedRole)`** inspects `event.senderFrame`: rejects non-top-level frames and verifies exact origin (`app://personalassistant` or dev origin) mapped to `mainWindow`, `hudWindow`, or `toastWindow`.
2. **Backend Supervision & Login Items:**
   - Spawns `pa-backend`, writes `StdinSecretsFrameSchema` over stdin, restarts up to 3 times on unexpected crash, and closes stdin on `before-quit`.
   - Applies `app.setLoginItemSettings({ openAtLogin: config.app.open_at_login })` strictly when `app.isPackaged && !process.env.PA_TEST_MODE`.
3. **`Info.plist`, Signing & DMG (`scripts/generate-assets.ts` + `scripts/build-dmg.ts`):**
   - `Info.plist` sets `LSUIElement: true`, `CFBundleIdentifier: "com.personalassistant.desktop"`, and usage descriptions (`Microphone`, `DownloadsFolder`, `AppleEvents`, `Accessibility`, `ScreenCapture`).
   - Compiles `macos-helper.swift` (`arm64-apple-macos14.0`), `pa-backend` & `pa` (`bun build --compile --target=bun-darwin-arm64`), Vite renderer, and Electron main/preload via `@electron/packager`.
   - **Inside-Out Signing & Hardened Runtime Entitlements Invariant:** Signed builds apply entitlements required for Hardened Runtime Bun/V8 execution (`com.apple.security.cs.allow-jit`, `com.apple.security.cs.allow-unsigned-executable-memory`), microphone capture (`com.apple.security.device.audio-input`), and Terminal AppleScript launch (`com.apple.security.automation.apple-events`), signing inner helpers/binaries individually (never `--deep`) before packaging `dist/PersonalAssistant-1.0.0-arm64.dmg`.

---

## 3. Complete Verification Matrix (v1.0)

1. **Compiled Contract Tests (`packages/shared`):** `ConfigSchema.parse()` / `RoutesFileSchema.parse()` `.superRefine()` invariants (`getUntrustedProviders`, `DefaultModes` immutability, empty YAML `null` sections, `SecretsSchema` URL check, unified alias & reserved-word collisions, `validateRoutesAgainstConfig` across `extra` & symlinks & APFS exact casing, `buildProviderEnv`, SQL FK & generated `CHECK` constraints, `deferred_talkbacks.raw_text`).
2. **Process Lock, Safety & Routes State (`pa-backend`):** `state.db` `PRAGMA locking_mode = EXCLUSIVE` dual-backend rejection + handover; `resolveSafePath` symlink escape & exact casing; `assertRawPathGitSafe` with `git-path info/exclude` in linked worktrees and monorepo subdirs; `routes.yaml` mutex + `If-Match` `409`.
3. **Failover & Provider Runner:** `google` -> `anthropic` Opus 5.5 first -> `codex` cooldown failover across calls; derived `TOOL_FREE_PROVIDERS` for untrusted tasks; prose-free error classification; caller `deadlineMs` non-penalty; `buildProviderEnv` isolation.
4. **Dictation & Native Paste:** Mock Soniox WS (`Authorization: Bearer`, PCM buffering, `<end>`/`<fin>` filter, `1000ms` drain timeout + `""` empty **text** frame, `partial` suppression, `finishing` hotkey immediate raw escape); `macos-helper paste` exit `2`/`3`/`4` + `defer` clipboard restore; `kAudioProcessPropertyIsRunningInput` per-process `activeBundleIds`; `.pdf` `extract-text` + `25 MB` cap.
5. **OpenWhispr Ingest & Triage:** Per-folder seeding, OpenWhispr bundle ID mic deferral, flat `SynthesisOutputSchema` (`todo_adds`, `todo_completes`), PA vs user `[x]` ownership + `already_done`/`unapplied` audit table, idempotent crash re-run, auto `info/exclude` on synthesis + tracked-file triage, `attach`/`new_project`/`dismiss` pinning & cleanup.
6. **Downloads Triage:** Per-dir seeding, `.pdf`/plain-text preview + `.docx`/`.rtf` metadata-only fallback, hash-idempotent Copy/Move (crash recovery) + `com.apple.quarantine` xattr preservation test.
7. **Voice Dispatch & Talk-Back:** `,`/`:` prefix requirement, `/api/voice/launch/:id/consume`, Talk-Back policy matrix (automatic vs `[Listen]` `409` while dictating, lazy distill, `resolved_at` post-playback), `pa talkback --from-hook` suppression/dedupe, `pa hooks install`, HTTP/SSE `pa.sock` contract.
8. **Electron UI & Signed DMG Smoke Verification:** Playwright Electron suite (`PA_TEST_MODE=1`) across all 5 views + HUD + Toast (verifying sanitized Markdown & CSP with zero console errors); mounted `dist/PersonalAssistant-1.0.0-arm64.dmg` `codesign --verify --strict`, `macos-helper --version`, `pa --help`, and `PA_TEST_MODE=1` backend health check.
