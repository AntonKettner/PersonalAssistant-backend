---
id: MTG-5
title: "Rolling cache: record up to 2 h into the past (opt-in)"
status: specced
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
- Setting `rollingCacheMinutes`: 0 (off, default) or 5–120.
- **Capture**: a hidden `BrowserWindow` (`show:false`, `backgroundThrottling:false`) captures the selected meeting mic (AEC/NS/AGC off, stereo kept) and encodes continuous Opus with WebCodecs `AudioEncoder` (gap-free); encoded packets go to main.
- **Storage (main)**: per-minute chunk files of length-prefixed Opus packets, AES-256-GCM encrypted with a key derived from the existing secret master key (`secretCrypto.js`), in `userData/rolling-cache/` (0700/0600), excluded from Time Machine (`tmutil addexclusion` / backup-exclude xattr); chunks beyond the window deleted. **Wiped** on startup, disable, quit, and sleep longer than the window.
- **Include past**: Start-meeting menu offers "Include last 5 / 15 / 30 / 60 / 120 min" (bounded by what exists); chunks are decrypted, decoded (WebCodecs `AudioDecoder` in the hidden window) and fed to the MeetingEngine as leading audio (sectionized offline).
- **No double capture**: paused while a meeting or dictation uses the same device, and when the selected mic is Bluetooth (holding it would force HFP).
- **PA ingest compatibility**: PA currently defers ingest while the app holds the mic (`watcher.ts` ~l.45–57, spec 03). The app writes a heartbeat file `userData/pa-recording-state.json` `{recording, pid, noteId, updatedAt}` while a meeting records; PA uses it for the app's own bundle ids (stale > 30 s = not recording) and falls back to mic-in-use only when the file is absent. PA spec 03 updated.
- Privacy indicator in tray + sidebar while the cache runs.
- Tests: retention math (fake clock), encryption round-trip, wipe on startup/disable, heartbeat staleness in PA watcher.
