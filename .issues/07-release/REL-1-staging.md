---
id: REL-1
title: Staging build with all issues verified
status: specced
priority: P0
repo: openwhispr-pa + PersonalAssistant
---
## Request
Reach one final version "in staging" where all issues are implemented and working in the application. Verification may use the computer, the internet, the user's Soniox key (already stored in the app) and the recorded stereo samples.

## Draft acceptance
- A `staging` build installed locally, every issue checked in the running app (screenshots / logs), Soniox verified with real audio samples.

## Technical spec
- **Bundled executables**: `pa-backend` (`bun build --compile` of `packages/backend/src/main.ts`), `pa` CLI (compiled), `macos-helper` — copied into `resources/bin/` and added to the `extraResources` allowlist (`electron-builder.json` ~l.110–146). Local `.env` excluded from packaging.
- **Supervision** (main process): spawn `pa-backend` with `PA_SUPERVISED=1`, stdin pipe carrying the `StdinSecretsFrameSchema` frame (PA spec 01 §2), restart with backoff on crash, stdin EOF on quit (backend exits within 1 s), lock/config failures surfaced in Settings › System without restart loops; clients use the default socket path. Backend uses the bundled `macos-helper` and `pa`.
- **Build**: `scripts/pa-build-local.sh` derives the app path from `productName`, signs inside-out (nested executables/frameworks, then the app; no `--deep`), with ad-hoc identity (each rebuild may trigger one keychain "Allow").
- **Branches**: fork `staging`, PA `staging`. Install `/Applications/Personal Assistant.app` after removing the earlier `OpenWhispr PA.app` test install; the stock OpenWhispr app stays installed (user wish) but must not run during verification.
- **Test hook**: `PA_TEST_AUDIO_INJECT=<wav>` env var (dev/staging only, main-process only, not exposed in preload) feeds a WAV into the MeetingEngine in place of capture.
- **Verification in the running app** (screenshots + logs): navigation; settings with shared Soniox key; Soniox upload of stereo + mono samples with speakers; sections meeting via the test hook incl. manual cut; stereo detection + Pedersen on stereo samples; rolling cache on/off + wipe; Command push-to-talk -> T3 thread created/sent; Insights cards; rename + logo; existing notes and saved key intact; PA ingests the finished meeting.
