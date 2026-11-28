---
id: REL-1
title: Staging build with all issues verified
status: verified (staging 2026-11-28)
priority: P0
repo: openwhispr-pa + PersonalAssistant
---
## Request
Reach one final version "in staging" where all issues are implemented and working in the application. Verification may use the computer, the internet, the user's Soniox key (already stored in the app) and the recorded stereo samples.

## Draft acceptance
- A `staging` build installed locally, every issue checked in the running app (screenshots / logs), Soniox verified with real audio samples.

## Technical spec
- **Bundled executables**: `pa-backend` and `pa` (`bun build --compile`), `macos-helper`, Silero legacy ONNX — in `resources/bin/` and the `extraResources` allowlist (`electron-builder.json` ~l.110–146). `.env` removed from `extraResources`.
- **Supervision** (main): spawn `pa-backend` with the allowlisted env (README), `PA_SUPERVISED=1` and the `StdinSecretsFrameSchema` frame (contents per PA spec 01 §2, read from the app's secure store; on key change the backend is restarted with a fresh frame); exit code 1 or an unexpected signal exit (crash) restarts with backoff and a crash-loop cap (5 in 2 min); deterministic startup errors (config invalid, `socket_path_too_long`, other non-transient `startup_failed` causes) exit 78 and "already running" keeps 2 — both stop restarts and show the error in Settings › System; stdin EOF on quit. Backend uses the bundled `macos-helper` and `pa`.
- **Terminal fallback** (`dispatch.ts` AppleScript): add `com.apple.security.automation.apple-events` entitlement and `NSAppleEventsUsageDescription`.
- **Build**: `scripts/pa-build-local.sh` derives the app path from `productName`, signs inside-out with `--entitlements resources/mac/entitlements.mac.plist` where needed (bundled executables, frameworks, then the app with `--identifier com.personalassistant.openwhispr`; no `--deep`), then smoke-tests `pa-backend --version` and `pa --help` inside the bundle (both new: exit 0 before any lock/socket work). Ad-hoc identity: each rebuild may trigger one Keychain "Allow".
- **Branches**: fork `staging`, PA `staging`. Install `/Applications/Personal Assistant.app` after removing the earlier `OpenWhispr PA.app` test install; the stock OpenWhispr stays installed but must not run during verification.
- **Test hook**: README architecture (env var only).
- **Verification in the running app** (screenshots + logs): navigation; settings with shared Soniox key; Soniox upload of stereo + mono samples with speakers; sections meeting via the test hook incl. manual cut and finalization; stereo detection + Pedersen on stereo samples; rolling cache on/off + wipe; Command push-to-talk -> T3 thread created/sent; Insights cards; rename + logo; existing notes and saved key intact; PA ingests the finished meeting only after finalization. Packaged capture and mic auto-select are checked separately from the injected-WAV path.
