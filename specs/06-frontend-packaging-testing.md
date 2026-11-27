# 06 — Frontend UX, Electron Shell, Packaging (.app/.dmg) & Testing

> **v1 change ([07](./07-openwhispr-fork.md)):** the Dictation view and Floating HUD move to the OpenWhispr PA fork; the PA shell keeps Inbox, History (meetings), Projects, Settings, and the Floating Action Toast.

## 1. Frontend Architecture (5 Focused Views + 2 Floating Panels)

Built with **React 19 + TypeScript (strict, zero `any`) + Tailwind CSS v4 + Lucide icons**, served from Electron's privileged origin `app://personalassistant/` (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`). **Security Invariant:** All Markdown rendering in Notes, Timeline, History, and Inbox cards disables raw HTML, enforced alongside pinned CSP (`default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'; img-src 'self' data:`).

### Main Window (`app://personalassistant/#/`) — 5 Views

1. **Inbox** *(Unified Action Queue + 3-Step First-Run Onboarding)*
   - First-run onboarding wizard (`POST /api/onboarding/complete` -> `kv_state('onboarding_completed')`): Step 1 macOS Permissions, Step 2 Soniox Key + explicit cloud disclosure (`Dictation cleanup` modes, `OpenWhispr`, `Downloads`, `Talk-Back` distillation / ElevenLabs), Step 3 Test Dictation.
   - Unified actionable cards: **Meeting Triage** (`Attach`, `New Project`, `Dismiss`), **Download Suggestions** (`Copy`, `Move`, `Deny`), **Deferred Talk-Backs** (`Listen`, `Dismiss`), and **Failed Meetings** (`Retry`; no Dismiss endpoint in v1.0).
2. **History** *(Dictation + Meetings)*
   - Searchable history (`GET /api/history?q=&type=`) covering **Dictations** (raw vs processed, mode, active app, copy button) and **Meetings** (renders the note Markdown via `GET /api/meetings/:noteId`, Re-sync / `Retry` buttons, plus `preexisting` OpenWhispr notes with on-demand Import).
3. **Dictation** *(Spokenly Replacement)*
   - Soniox Region (`us`/`eu`/`jp`/`in`), Model (`stt-rt-v6`), Languages, Custom Terms, Microphone selector (`enumerateDevices`), Global Hotkey status, **Modes** CRUD editor (`id`, `name`, `prompt`, `output`, optional `stt_model`/`smart_spacing`/`smart_capitalization`, per-app `apps[]`), Word Replacements, and inline **Test Dictation** box (`POST /api/dictation/test-text`).
4. **Projects** *(`routes.yaml` Editor)*
   - Create/edit routes showing live `confined`, `exists`, and `rawGitSafe` validation badges from `pathStatus`, enforcing `If-Match` ETag (`409` conflict handling).
5. **Settings** *(System, Vault, Providers, Voice, Diagnostics)*
   - **Startup & Tray:** Auto-start at user login (`open_at_login`, default `true`), Show in Dock (`show_in_dock`, toggles `app.dock.show()`/`hide()` while preserving open windows), Sound Cues.
   - **macOS Permissions (Electron Main via `window.pa.system`):** Live status via `systemPreferences.getMediaAccessStatus('microphone' | 'screen')` + `systemPreferences.isTrustedAccessibilityClient(false)` + deep-link buttons to System Settings (plus note on `Terminal.app` TCC permissions for Computer Use).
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
   - Registers privileged `app://` scheme before `app.whenReady()`. Denies unexpected `will-navigate` and all `setWindowOpenHandler` popups.
   - **Main `assertSender(event, allowedRole)`** inspects `event.senderFrame`: rejects non-top-level frames and verifies exact origin (`app://personalassistant` or dev origin) mapped to `mainWindow`, `hudWindow`, or `toastWindow`.
2. **Backend Supervision & Login Items:**
   - Spawns `pa-backend` with `PA_SUPERVISED=1`, writes `StdinSecretsFrameSchema` over stdin, restarts up to 3 times on unexpected crash (never restarting on invalid startup config or `already_running`), and closes stdin on `before-quit`.
   - Applies `app.setLoginItemSettings({ openAtLogin: config.app.open_at_login })` strictly when `app.isPackaged && !process.env.PA_TEST_MODE`.
3. **`Info.plist`, Signing & DMG (`scripts/generate-assets.ts` + `scripts/build-dmg.ts`):**
   - `Info.plist` sets `LSUIElement: true`, `CFBundleIdentifier: "com.personalassistant.desktop"`, and macOS TCC usage descriptions.
   - Compiles `macos-helper.swift` (`arm64-apple-macos14.0`), `pa-backend` & `pa` (`bun build --compile --target=bun-darwin-arm64`), Vite renderer, and Electron app via `@electron/packager`.
   - **Inside-Out Signing & Hardened Runtime Entitlements Invariant:** Signed builds apply Hardened Runtime entitlements for Bun/V8 execution (`allow-jit`, `allow-unsigned-executable-memory`), mic capture (`device.audio-input`), and Terminal AppleScript (`automation.apple-events`), signing inner helpers/binaries individually (never `--deep`) before packaging `dist/PersonalAssistant-1.0.0-arm64.dmg`.

---

## 3. Complete Verification Matrix (v1.0)

1. **Compiled Contract & `flock` Tests (`packages/shared`):** `ConfigSchema.parse()` / `RoutesFileSchema.parse()` / pure `loadValidated()` invariants (`getUntrustedProviders`, `AbsolutePathSchema`, `DefaultModes` isolation, YAML `null` sections, `SecretsSchema` URL check, alias/`DISPATCH_RESERVED_WORDS` incl. `hey`/`ok`, `.git/hooks` + `.GIT/x` rejections, `assertConfinedPath` chain & dangling symlink rejections, APFS casing, `meetingClassificationSchema`/`downloadClassSchema`, `z.toJSONSchema()`, `sanitizeSynthesis()`, all **8 Response DTOs**, `buildProviderEnv`, `STATE_DB_OPEN_PRAGMAS` (`wal`, `foreign_keys = 1`), and `lock.test.ts` 3-case `Bun.spawn` `flock` suite including `SIGKILL` + surviving child).
2. **Process Lock, Safety & Settings Choke Point (`pa-backend`):** `PA_SUPERVISED=1` `already_running` non-adoption, `1s` `stdin`-EOF exit + restart handover (B acquires the lock while A exits) vs unsupervised `GET /api/health` exit `0`; invalid startup pair exits non-zero; settings mutex across `PUT /api/config`, `PUT /api/routes` (`If-Match` `409`), `fs.watch` reload (SSE emitted on changed hash, no-op suppressed, last-good retained + `hud.alert` on invalid), and `new_project`; `resolveSafePath` `.git`/symlink/dangling rejections; `appendGitExclude` anchored `/` + `O_NOFOLLOW` + linked worktrees & subdirs.
3. **Failover & Provider Runner:** `google` -> `anthropic` Opus 5.5 first -> `codex` cooldown failover across calls; derived `TOOL_FREE_PROVIDERS`; unparseable envelope -> `unavailable` (cooldown) vs schema mismatch -> `invalid_output` (no cooldown); caller `deadlineMs` non-penalty; `buildProviderEnv` isolation.
4. **Dictation & Native Paste:** Mock Soniox WS (`Authorization: Bearer`, PCM buffering, `<end>`/`<fin>` filter, `1000ms` drain timeout + `""` empty **text** frame, `partial` suppression, `finishing` hotkey immediate raw escape); `macos-helper paste` exit `2`/`3`/`4` + `defer` clipboard restore; `kAudioProcessPropertyIsRunningInput` per-process `activeBundleIds`; `.pdf` `extract-text` + `25 MB` cap.
5. **OpenWhispr Ingest & Triage:** Per-folder seeding, OpenWhispr mic deferral, note-status transition table (no auto-resurrection on `preexisting`/`dismissed`/`failed`), named test `"re-sync replaces open tagged lines, preserves [x] and untagged lines, second run is byte-identical"`, `sanitizeSynthesis()` dropping empty lines, `GET /api/meetings/:noteId` (`256 KB` cap, `null` when missing/unconfined), `failedMeetings` Inbox/History `Retry`, `already_done`/`unapplied` audit table, idempotent crash re-run, and `attach`/`new_project`/`dismiss`.
6. **Downloads Triage:** Per-dir seeding (`confidence = 0`), `.pdf`/plain-text preview & `.docx`/`.rtf` metadata-only fallback, Tier-1 zero-LLM route, `queued` free `quota` deferral vs `attempts` backoff -> `failed` (incl. `unavailable`, `is_error`) + `/scan` re-queue, `.git/hooks` & confinement rejection (`409` on resolve), resolve invariants (exclusive first-free `-N` publish, `(dev, ino)` sole-copy guard, crashed Move/Copy observed-fact status, `com.apple.quarantine` preservation).
7. **Voice Dispatch & Talk-Back:** Custom `config.voice.computer_use_prefixes` + `,`/`:` required, `/api/voice/launch/:id/consume`, T3 webhook HMAC fail-closed test, Talk-Back policy matrix (automatic vs `[Listen]` `409` on dictating, lazy distill, `resolved_at` post-playback), `pa talkback --from-hook`, `pa hooks install`, HTTP/SSE `pa.sock` contract.
8. **Electron UI & Signed DMG Smoke Verification:** Playwright Electron suite (`PA_TEST_MODE=1`) covering all 5 views (incl. History Markdown render & Inbox/History `Retry`) + HUD + Toast + `assertSender` cross-role/iframe/origin rejection + `will-navigate`/popup denial + sanitized Markdown/CSP (`0` console errors); mounted `.dmg` `codesign --verify --strict`, `macos-helper --version`, `pa --help`, and `PA_TEST_MODE=1` backend check.
