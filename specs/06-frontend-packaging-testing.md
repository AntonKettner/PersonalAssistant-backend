# 06 — Desktop Frontend, Electron Shell, Packaging (.app/.dmg) & Testing

## 1. Frontend Architecture (`apps/desktop`)

Built with **React 19 + TypeScript (strict, zero `any`) + Tailwind CSS v4 + Lucide icons**, bundled with Vite inside Electron. Connects exclusively to the authenticated loopback backend (`http://127.0.0.1:<port>` + `Bearer <token>` via Electron Preload bridge — never touching Node `fs` directly from renderer).

### Window Topology (3 Distinct BrowserWindows)

1. **Main Window (`/#/`):** macOS `hiddenInset` titlebar, adaptive dark/light native styling, persistent left sidebar with live daemon status pill and 8 views:
   - **Overview:** Watcher health cards (OpenWhispr, Downloads, Soniox Dictation, Talk-Back), live Provider Failover status badge (`Active: Google` or `Failed Over -> Anthropic Opus 5.5`), real-time SSE activity feed, quick test buttons.
   - **Dictation (Spokenly):** Soniox config (Region `us`/`eu`/`jp`/`in`, Model selector + `Refresh Models` calling `/api/dictation/models`, Streaming toggle, Languages, Custom Terms chips, Endpoint Detection, Fallback STT), Microphone selector (`enumerateDevices`), **Modes & AI Presets** CRUD editor (prompt, output mode, per-app bundleId auto-switching), Word Replacements table, Delivery settings, live in-app test dictation panel, and searchable History + Word/Duration Stats.
   - **Meetings & Triage:** OpenWhispr sync status (`Sync Now` / `Dry Run`), processed meeting list showing Summary, Timeline, and `Task Updates Applied` diff, plus **Interactive Triage Inbox** cards with inline forms for `[A]` Attach Existing Project, `[B]` New `~/Privat/<Name>` Folder, `[C]` New Git Repo, `[D]` Personal Note.
   - **Downloads:** Pending suggestions queue with `[Copy]` (default), `[Move]`, `[Open]`, `[Deny]` buttons, `Scan Now`, history log, and dismissed rules list.
   - **Voice & Talk-Back:** Prefix test box (showing parsed route: Computer-Use vs Thread/Project vs General + live dispatch button), Computer-Use launcher preference (`terminal`/`ghostty`/`tmux`), Talk-Back TTS settings (`macos_say`/`elevenlabs`/`local_cmd`, voice, mute-during-calls toggle), and Deferred Talk-Backs list with `[Listen]`.
   - **Projects & Routes:** Full editor for `routes.yaml` (people, keywords, domains, OpenWhispr folders, tags, download subdirs, paths) displaying live path-confinement & `git check-ignore` status badges.
   - **Providers & Failover:** Reorderable provider chain (`google` -> `anthropic-opus` -> `codex`), enable/disable toggles, live circuit-breaker state (`closed`/`open`/`half_open` + cooldown countdown), failover history log, Reset button, and **"Simulate Google Quota Exhaustion → Test Opus 5.5 Failover"** verification button.
   - **Settings & System:** App preferences (**Auto-start on boot ON by default**, Show in Dock toggle, Sound cues toggle, Global hotkeys), **macOS Permissions** panel powered by `macos-helper permissions` with direct *"Open System Settings"* deep-link buttons (Microphone, Accessibility, Screen Recording), **API Keys Vault** (masked status + write-only inputs for Soniox, ElevenLabs, T3 Webhook secret stored via `safeStorage`), and Diagnostics (`pa doctor` checks + export logs).

2. **Floating Dictation HUD Pill (`/#/hud`):**
   - Frameless, transparent, `alwaysOnTop: true`, `hasShadow: true`, non-activating panel (`focusable: false` when idle/recording so cursor focus stays in the target app!).
   - Captures microphone via Web Audio `AudioWorklet` -> `16kHz` mono `Int16` PCM -> streams over `/ws/dictation` -> renders animated live waveform, active mode chip, streaming Soniox interim (muted grey) + final (crisp white/dark) text, and `[Cancel]` / `[Done]` controls.

3. **Floating Action Toast (`/#/toast`):**
   - Compact top-right non-activating overlay spawned when SSE receives `download.suggested`, `triage.created`, `talkback.deferred`, or `provider.failover`.
   - Renders direct clickable buttons (`Copy` / `Move` / `Open` / `Deny`, `Open Triage`, `Listen`, `Dismiss`) with auto-dismiss timer for non-critical alerts (pauses on hover).

---

## 2. Electron Main Process Lifecycle (`apps/desktop/src/main/`)

1. **Single Instance Lock:** `app.requestSingleInstanceLock()`; handles `personalassistant://` URLs cleanly.
2. **Backend Supervision:** Spawns compiled `Resources/bin/pa-backend` (or `bun run` in dev) on `127.0.0.1:0` passing per-session 256-bit `PA_AUTH_TOKEN`, polls `/api/health`, syncs Keychain `safeStorage` secrets via `POST /api/secrets/sync`, and kills child cleanly on `before-quit`.
3. **Auto-Start on Boot by Default:**
   - Unless `PA_TEST_MODE=1`, applies `app.setLoginItemSettings({ openAtLogin: config.app.open_at_login })` at boot (default `true`) and whenever toggled in Settings.
4. **Menu Bar Tray & Dock Behavior:**
   - Always visible in macOS menu bar with quick toggles (Start/Stop Dictation, Mute Talk-Back, Triage Inbox badge, Open Dashboard, Quit). Respects `config.app.show_in_dock` (`false` by default -> `app.dock.hide()`).

---

## 3. Native Packaging Pipeline (`scripts/generate-assets.ts` & `scripts/build-dmg.ts`)

Produces a self-contained macOS arm64 application bundle and disk image without external GUI signing dependencies:
1. **`scripts/generate-assets.ts`:** Renders custom original vector icon -> `iconutil -c icns` (`assets/icon.icns`) + synthesizes clean chime `assets/start.wav` and `assets/end.wav` via pure Node/Bun WAV writer.
2. **`scripts/build-dmg.ts`:**
   - Compiles `packages/native/macos-helper.swift` via `swiftc -O -target arm64-apple-macos14.0` -> `macos-helper`.
   - Compiles `packages/backend` -> `pa-backend` and `packages/cli` -> `pa` using `bun build --compile --target=bun-darwin-arm64`.
   - Builds `apps/desktop` (Vite renderer + main + preload).
   - Packages `dist/PersonalAssistant.app` via `@electron/packager` (`platform: "darwin"`, `arch: "arm64"`, `appBundleId: "com.personalassistant.desktop"`, `appVersion: "1.0.0"`, `LSUIElement: true`, `NSMicrophoneUsageDescription`, `NSAppleEventsUsageDescription`, `NSAccessibilityUsageDescription`, `CFBundleURLTypes: ["personalassistant"]`), copying `macos-helper`, `pa-backend`, `pa`, and `assets/*.wav` into `Contents/Resources/bin` & `Contents/Resources/assets`.
   - Applies ad-hoc deep codesign: `codesign --force --deep --sign - dist/PersonalAssistant.app`.
   - Stages `Applications` symlink + `.app` and builds compressed `dist/PersonalAssistant-1.0.0-arm64.dmg` via `hdiutil create -volname "PersonalAssistant" -srcfolder <staging> -ov -format UDZO`.

---

## 4. Complete Feature & Packaging Verification Matrix

1. **Static & Unit Checks:** `bun run typecheck` (0 errors, 0 `any`), `bun test` covering:
   - Zod schemas, path confinement (`../` + symlink escape), `git check-ignore`, backup snapshots, `ANTHROPIC_API_KEY` stripping.
   - `ProviderFailoverChain`: simulated Google `429` / `RESOURCE_EXHAUSTED` quota exhaustion -> opens Google circuit breaker -> transparently fails over to **Anthropic Opus 5.5** first -> persists `provider_health` & `failover_events` -> recovers via `half_open` after cooldown.
   - Mock Soniox WS Server: verifies `Authorization: Bearer` handshake header, rejects JSON-embedded key, streams PCM chunks, accumulates `is_final` vs interim tokens, EU endpoint URL, custom terms, word replacements, app-specific auto-mode selection, fallback STT on error, and history/stats.
   - OpenWhispr: synthetic WAL SQLite fixture testing schema check, `note_type = 'personal'` inside `Meetings`, Stop quiet-window + dead PID ignore, `min_words`, 5s speaker coalescing, 3-tier routing, backup + `--allowedTools Read,Edit,Write,Glob,Grep`, and `[A]/[B]/[C]/[D]` triage scaffolding + `routes.yaml` atomic update.
   - Downloads: preexisting seeding, ignore extensions, 2s settle check, `WhereFroms`, bounded text/DOCX preview, noise gate silence, collision-safe copy/move, and `sha256` deny persistence.
   - Voice & Talk-Back: EN/DE computer-use prefix vs thread/project routing, Claude `Stop` hook JSON (`stop_hook_active`), distiller fallback, active-call/dictation mute deferring to `[Listen]` toast, audio lock serialization.
   - Auth Middleware & REST/SSE/WS endpoints: bearer token enforcement, strict loopback CORS, health/config/routes/dictation/triage/downloads/providers/talkback endpoints.
2. **Swift Helper Verification:** Run compiled `macos-helper --version` and `macos-helper permissions` verifying valid JSON output.
3. **Frontend Visual & Interactive Verification:** Boot isolated backend (`PA_TEST_MODE=1`) + Vite frontend and verify all 8 views + `#/hud` + `#/toast` render with zero console/page errors, working interactive triage, download Copy/Deny, and live Google -> Opus 5.5 failover test.
4. **Packaged `.app` & `.dmg` Verification:** Mount `dist/PersonalAssistant-1.0.0-arm64.dmg` via `hdiutil attach -nobrowse -readonly`, verify `Info.plist`, `codesign --verify`, embedded `macos-helper`, `pa --help`, and `PA_TEST_MODE=1` startup health check of embedded `pa-backend`, then detach cleanly.
5. **Repo Hygiene:** Zero PII/secrets grep pass, zero `Co-Authored-By:` trailers in `git log`, clean `git status`, push `main` to `origin`.
