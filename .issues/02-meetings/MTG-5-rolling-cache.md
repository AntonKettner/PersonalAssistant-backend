---
id: MTG-5
title: "Rolling cache: record up to 2 h into the past (opt-in)"
status: verified (staging 2026-11-28)
priority: P1
repo: openwhispr-pa
---
## Request
Optional rolling audio cache: when starting a meeting the user can say "record not just from now but from N minutes ago", up to 2 hours back. Done cleverly, and only when enabled in settings (off by default).

## Draft acceptance
- Off by default; when on, a bounded ring buffer (memory/disk-efficient, encrypted or at least private, never synced) keeps the last N minutes (setting, max 120).
- Start-meeting offers "include last X min"; the cached audio is transcribed as the first section(s).
- Clear privacy indicator while the cache is active; cache wiped on disable/quit.

## Technical spec
- Setting `rollingCacheMinutes`: 0 (off, default) or 5–120. Probe `AudioEncoder.isConfigSupported({codec:'opus'})` at enable; unsupported -> visible error, stays off.
- **Capture**: hidden `BrowserWindow` loaded from `file://` (`show:false`, `backgroundThrottling:false`; WebCodecs needs a secure context) captures the selected meeting mic (AEC/NS/AGC off). Mono -> one Opus stream; dual-mic stereo -> **two independent mono Opus streams** (no joint stereo, keeps L/R for Pedersen). Continuous `AudioEncoder` output (gap-free) sent to main with capture timestamps.
- **Storage (main)**: per-minute chunk files containing decoder config + timestamped packets, AES-256-GCM with a random per-boot key held only in memory (the cache is wiped on startup anyway), under `userData/rolling-cache/` (0700/0600, Time Machine excluded). Chunks beyond the window deleted; wiped on startup, disable and quit.
- **Include past** (only when the Meetings provider has a file model): Start-meeting menu offers "Include last 5 / 15 / 30 / 60 / 120 min" (bounded by what exists, selected by wall clock). Chunks decoded (`AudioDecoder` in the hidden window) and fed to the MeetingEngine as timestamped leading audio; gaps (pause, sleep, device change) are preserved as gaps; offline sectionizing runs on the sample clock.
- **No double capture**: paused while a meeting or dictation uses the same device, and when the selected mic looks like Bluetooth (label heuristic: AirPods / Bluetooth / Hands-Free / Headset; documented limitation).
- Heartbeat `rollingCache: true` per README so PA ingest is never blocked by the cache.
- Privacy indicator in tray + sidebar while the cache runs.
- Tests: retention math (fake clock), wall-clock selection with gaps, encryption round-trip, wipe on startup/disable.
