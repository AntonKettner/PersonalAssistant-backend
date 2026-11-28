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
- Setting `rollingCacheMinutes`: 0 (off, default) or 5–120. When >0 the main process keeps a mic capture (selected meeting mic, stereo preserved) in a **disk ring** of 1-minute Opus/WebM chunk files (MediaRecorder restarted per minute so every chunk decodes alone; ~30 MB per 2 h) under `userData/rolling-cache/` (dir 0700, files 0600, excluded from any sync/backups list), oldest deleted beyond the limit.
- Start meeting menu: "Start now" / "Include last 5 / 15 / 30 / 60 / 120 min" (bounded by what exists). Included chunks are decoded to PCM and fed through the normal section pipeline as leading sections (cut by the sectionizer rules offline).
- Privacy: persistent indicator in tray + sidebar while the cache runs; cache wiped on disable, on quit, and on sleep longer than the window; paused while dictation or a meeting already captures the same device (no double capture).
- Tests: ring retention math with fake clock, chunk deletion, wipe on disable.
