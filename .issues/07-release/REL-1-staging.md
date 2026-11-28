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
- **PA backend inside the app**: PA backend compiled with `bun build --compile` into `resources/bin/pa-backend` and supervised by the app (spawn on launch with stdin pipe; stdin EOF -> backend exits within 1 s, as specced in PA 01); `pa.sock` reachable by the Command bridge and the Threads/Insights views. Backend crash -> restart with backoff, status shown in Settings.
- **Branches**: fork `staging` (from integrated `pa/main` work), PA `staging`; local build `bun run build:mac:local`, installed to `/Applications/Personal Assistant.app`.
- **Verification in the running app** (screenshots + logs): navigation; settings surfaces with shared Soniox key; upload of stereo + mono samples via Soniox async with speakers; meeting in sections mode fed from a sample through a loopback/virtual input or a test hook that injects a WAV into the capture pipeline; star bubble manual cut; stereo detection + Pedersen output on the stereo samples; rolling cache on/off; Command push-to-talk -> thread created/sent in T3 Code; Insights cards populated; rename + logo visible; existing notes and saved key intact.
