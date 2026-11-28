# Issues — Personal Assistant app rework

Source: user voice notes of 2026-11-28 after first look at the installed OpenWhispr PA build. Each issue is one file with front matter (`id`, `status`, `priority`, `repo`). Status flow: `draft` -> `specced` (council-reviewed technical spec) -> `in-progress` -> `done` (verified in the staging build).

| ID | Category | Title | Priority |
| --- | --- | --- | --- |
| STT-1 | Speech-to-text | [Dictation + Meetings STT settings with one shared provider key](01-speech-to-text/STT-1-shared-provider-keys.md) | P0 |
| STT-2 | Speech-to-text | [Soniox fine-grained settings everywhere](01-speech-to-text/STT-2-soniox-fine-settings.md) | P0 |
| STT-3 | Speech-to-text | [Soniox for audio upload (async)](01-speech-to-text/STT-3-soniox-upload.md) | P0 |
| MTG-1 | Meetings | [Note recording becomes the Meetings section](02-meetings/MTG-1-meetings-section.md) | P0 |
| MTG-2 | Meetings | [Sectioned recording (3–10 min) + star bubble](02-meetings/MTG-2-sections-star-bubble.md) | P0 |
| MTG-3 | Meetings | [Live preview, intermediate summaries and custom commands](02-meetings/MTG-3-live-preview-intermediate.md) | P1 |
| MTG-4 | Meetings | [Stereo dual-mic mode with auto-selection and separation pipeline](02-meetings/MTG-4-stereo-dual-mic.md) | P0 |
| MTG-5 | Meetings | [Rolling cache: record up to 2 h into the past (opt-in)](02-meetings/MTG-5-rolling-cache.md) | P1 |
| NAV-1 | Navigation | [Main tabs Meetings + Threads, everything else under Platform](03-navigation/NAV-1-navigation.md) | P0 |
| THR-1 | Threads | [Voice commands attach to an existing or a new thread](04-threads/THR-1-voice-threads.md) | P1 |
| THR-2 | Threads | [T3-style threads view with per-project categories](04-threads/THR-2-thread-categories.md) | P1 |
| INS-1 | Insights | [Insights with STT, LLM and subscription telemetry](05-insights/INS-1-insights-telemetry.md) | P1 |
| BRD-1 | Branding/UI | [Rename to Personal Assistant + new logo](06-branding-ui/BRD-1-rename-logo.md) | P0 |
| BRD-2 | Branding/UI | [Own look, accessible relevant tabs, better animations](06-branding-ui/BRD-2-look-animations.md) | P2 |
| REL-1 | Release | [Staging build with all issues verified](07-release/REL-1-staging.md) | P0 |

## Source and license rules for ports
- New Media Sprachassistenten is proprietary (© NewMedia): its behavior, algorithms and constants are **reimplemented** from the specs here; no source files are copied.
- The dual-mic separator project (Apache-2.0, the user's own) is ported with its `LICENSE`/`NOTICE` (incl. bundled ONNX Runtime Web MIT, vad-web ISC, Silero MIT).
- T3 Code (MIT): small pure helpers/shapes may be ported with the MIT notice; never its names, logos or visual trade dress.

## Quality bar and non-goals
- Target: one user, one Mac (Apple Silicon, macOS 26), a locally installed staging build. Must not lose meeting audio/text, saved keys or existing notes, and must not leak audio or credentials. Not hardened for multi-user, enterprise or other OSes.
- Non-goals: Windows/Linux paths (left as upstream), cloud sync/team features, live translation, hardware testing beyond the recorded samples. Implementers verify line-level details against the code; specs fix contracts and decisions, not every call site.

## Meeting audio architecture (MTG-2, MTG-4, MTG-5 reference this)
- **Capture**: meeting mic stays in the renderer worklet (`meetingRecordingStore.ts`), frames tagged with channel count and sent to main on a dedicated engine IPC channel (sections mode never waits for a provider socket). macOS system audio comes from main (`audioTapManager.js`). Main downmixes mic frames to mono for every existing consumer (realtime providers, echo dedupe, AEC), so mono devices stay byte-for-byte unchanged. The engine receives **post-AEC / post-echo-gate mono** mic audio for mono devices and **raw L/R** for dual-mic stereo (AEC/echo gate bypassed for the engine only). The rolling cache captures in its own hidden window (MTG-5) and pauses while a meeting uses the same device.
- **Engine**: `MeetingEngine` in main owns sessions (`idle -> recording(mode) -> draining -> finalized | failed`), cuts, jobs and persistence. VAD, resampling and Pedersen DSP run in an Electron **`utilityProcess`** (pattern of `src/helpers/onnxWorkerClient.js`); a worker crash restarts it and re-queues affected jobs, never killing main.
- **Rates / models**: capture 24 kHz mono or stereo; the engine resamples to 16 kHz for VAD, DSP and file transcription. Silero **legacy** ONNX (MIT, from the dual-mic project's vendor dir) bundled in `resources/bin/` + `extraResources`, for session and per-speaker VAD.
- **Spool (crash safety)**: main appends the **raw capture** (24 kHz, original channel count) per stream to spool files in `userData/meeting-audio/<sessionId>/` (dir 0700, files 0600, Time Machine excluded) **before** handing frames to the worker, fsync about every 5 s; a new spool file starts on every channel-mode change, and each section records its spool file + offsets. Resampled audio is always regenerable from the spool. A spool is kept until every job of its session is terminal; audio of failed jobs is then copied to its own file (kept until retried or the note is deleted) and the spool deleted; orphans swept at startup.
- **Data model** (app DB, idempotent migrations): `meeting_sessions(id, note_id, state, base_transcript_json, published_rev, published_at, created_at)` — rows exist **only for sections-mode recordings** (live mode creates none and keeps upstream behavior), `meeting_sections(id, session_id, section_index, started_ms, ended_ms, cut_reason, summary, created_at)`, `meeting_section_jobs(id, section_id, stream, status, audio_offset, audio_length, transcript_json, attempts, next_retry_at, error, updated_at)`.
- **Resume**: the transcript a note had before its first session is stored once as `base_transcript_json` on that first session; later sessions store none. Publish = base + every session's result in session order (timestamps offset after the previous end); `speaker_mappings` re-applied on every publish. Any session's retry republishes the whole note this way, so no fix is ever overwritten by a stale snapshot. `published_rev` is a **per-note** counter: each publish sets it to MAX over the note's sessions + 1.
- **Retries**: retryable errors (network, timeout, 5xx, 429) back off exponentially (2 s doubling, max 60 s per wait) for up to 15 min per job (30 min while draining); fatal errors (other 4xx, decode) fail immediately. Publish happens once every job is terminal; failed sections get a placeholder.
- **Single writer**: for notes with an unfinalized (sections-mode) session the engine is the only writer of `notes.transcript`. Disabled/guarded for them: renderer writes (`persistLiveTranscript`, final-around-stop, `beforeunload`, `NoteEditor` writes while draining), `_retroactiveMapping`, `_tryAutoLabelOneOnOne`, post-stop `_startOrSkipDiarization`, and the raw diarization temp-PCM capture (`meetingDiarizationStream`/`meetingMicDiarizationStream`) — no meeting audio in `os.tmpdir()`. Live mode keeps upstream behavior, plus `_startOrSkipDiarization` unlinks `rawPcmPath` on every early return.
- **PA contract**: PA ingest requires **every** `meeting_sessions` row of a note to be `finalized` (polling, sync and retry); notes with a session row are never classified `preexisting` by folder seeding; a `done` note whose `MAX(published_rev)` exceeds the applied rev goes back to `active` and is re-synthesized. PA checks `meeting_sessions` via `sqlite_master` on each read (optional table; stock DBs keep working). Heartbeat file `userData/pa-recording-state.json` `{meeting: {noteId, sessionId, state} | null, rollingCache, bundleId, pid, updatedAt}` every 5 s while a meeting records/drains or the cache runs; PA uses it instead of mic-in-use for the app's own bundle while fresh (< 30 s); the cache alone never defers ingest. PA spec 03 updated accordingly.
- **File-model requirement**: sections mode, stereo speaker separation and "Include past" need a Meetings file model. With a streaming-only provider the recording card says so before capture starts, records in live mode (mono downmix) and hides "Include past".
- **Owner loss / crashes**: renderer reload or crash = stop: cut, drain, finalize, plus a system notification and tray state "Recording stopped". Main crash: at startup, unfinalized sessions are recovered from their spools (open section included), drained and published.
- **Test hook**: `PA_TEST_AUDIO_INJECT=<wav>` (env var only, main process only, never in preload) replaces mic capture with the WAV for the engine.

## Process environment and credentials
- Electron spawns `pa-backend` with an **allowlisted** environment (PA's existing `PROVIDER_ENV_ALLOWLIST` from `packages/shared/src/env.ts` — incl. `XDG_*`, proxy/CA vars, `CLAUDE_CONFIG_DIR`, `CODEX_HOME` — plus `PA_*`); app provider keys reach PA only through the stdin secrets frame. PA spawns child processes (`t3`, `claude`, `codex`, login shell, Terminal launch) with an allowlisted environment as well, never forwarding app keys.

## Verified facts (spike 2026-11-28)
- Keychain: items `OpenWhispr Safe Storage` and `OpenWhispr` exist; no `OpenWhispr PA Safe Storage` although the installed test build had productName "OpenWhispr PA" -> safeStorage follows `app.setName("OpenWhispr")`; keeping setName keeps saved keys readable.
- `t3` CLI: `thread list --project <path|id> --json` fails for an unregistered path ("No T3 Code project matches"); rows: threadId, projectId, title, link, status (observed `running`, `completed`), createdAt, updatedAt, pinned, settled, snoozed, itemCount, model, providerInstanceId. `thread show <id> --messages N --json` -> `{thread:{…, activeRunId, pendingRequestCount, archived, worktreePath}, messages:[{role, runId, text}]}`.
- onnxruntime-node (app.asar) loads Silero v5 and legacy ONNX models inside `worker_threads` under the app's Electron runtime; the app already runs ONNX in a `utilityProcess` (`src/helpers/onnxWorkerClient.js`) — reuse that pattern.
- WebCodecs `AudioEncoder`/`AudioDecoder` Opus 48 kHz mono+stereo supported in a hidden `file://` BrowserWindow (Electron 43); not in `data:` URLs (non-secure context).
- `bun build --compile packages/backend/src/main.ts` produces a working 64 MB binary.
- Soniox: realtime `stt-rt-v6`, async `stt-async-v6`, REST flow per docs (see STT-3).
- NM uses speaker anchors for mono parts > 0 (it is a port, not a new algorithm).
- T3 state DB `~/.t3/userdata/statev2.sqlite`, table `projection_projects(project_id, title, workspace_root, created_at, updated_at, deleted_at, pinned_at, archived_at, …)`; `t3 thread list --project <path>` resolves a path *inside* a project to the enclosing project, so exact binding needs this read-only lookup.
- Claude Agent SDK usage request works from a `bun build --compile` binary with `pathToClaudeCodeExecutable` = resolved `claude` and `skipBehaviors: true`, without sending a prompt; returns `rate_limits_available` and windows incl. `five_hour`, `seven_day`, `seven_day_opus`, `seven_day_sonnet`, `extra_usage`.
