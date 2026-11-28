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
- **Capture**: meeting mic stays in the renderer worklet (`meetingRecordingStore.ts`); frames are tagged with their channel count. macOS system audio is already captured in main (`audioTapManager.js`). Main downmixes mic frames to mono for every existing consumer (realtime providers, echo dedupe, AEC), so mono devices stay byte-for-byte unchanged; only the MeetingEngine receives L/R. The rolling cache captures in its own hidden window (MTG-5) and pauses while a meeting uses the same device.
- **Engine**: `MeetingEngine` in main owns the session state machine (`idle -> recording(mode) -> draining -> finalized | failed`), section cuts, section jobs and persistence. VAD, resampling and Pedersen DSP run in an Electron **`utilityProcess`** (pattern of `src/helpers/onnxWorkerClient.js`); a worker crash restarts it and marks the affected section failed-retryable, never killing main.
- **Rates**: capture 24 kHz (existing) mono or stereo; the engine resamples to 16 kHz for VAD, DSP and file transcription. Silero **legacy** ONNX model (MIT, from the dual-mic project's vendor dir) bundled in `resources/bin/` + `extraResources`, used for session and per-speaker VAD.
- **Section audio**: clips stored under `userData/meeting-audio/<noteId>/` (0700/0600, Time Machine excluded), deleted after publish except failed sections (kept until retried or note deleted); orphans swept at startup.
- **Single writer**: in sections mode the engine is the only writer of `notes.transcript`. Renderer writes (`persistLiveTranscript`, final-around-stop, `beforeunload`, diarization listener) and post-stop `_startOrSkipDiarization` are disabled for those notes. Publish happens once every section is terminal (done, or failed after auto-retries with a placeholder); a later manual retry republishes.
- **Finalization contract with PA**: app table `meeting_sessions(note_id, mode, state, published_at)`; PA ingest requires `state = 'finalized'` for notes that have a session row (polling, sync and retry paths). Heartbeat file `userData/pa-recording-state.json` `{meeting: {noteId, state} | null, rollingCache, bundleId, pid, updatedAt}` every 5 s while a meeting records/drains or the cache runs; PA uses it instead of mic-in-use for the app's own bundle while fresh (< 30 s); the cache alone never defers ingest.
- **Renderer reload / owner loss**: treated as a stop: the current section is cut, the session drains and finalizes. Main-process crash: at startup, sessions not finalized are drained from stored section audio and published.
- **Test hook**: `PA_TEST_AUDIO_INJECT=<wav>` (env var only, main process only, never in preload) replaces mic capture with the WAV for the MeetingEngine.
## Verified facts (spike 2026-11-28)
- Keychain: items `OpenWhispr Safe Storage` and `OpenWhispr` exist; no `OpenWhispr PA Safe Storage` although the installed test build had productName "OpenWhispr PA" -> safeStorage follows `app.setName("OpenWhispr")`; keeping setName keeps saved keys readable.
- `t3` CLI: `thread list --project <path|id> --json` fails for an unregistered path ("No T3 Code project matches"); rows: threadId, projectId, title, link, status (observed `running`, `completed`), createdAt, updatedAt, pinned, settled, snoozed, itemCount, model, providerInstanceId. `thread show <id> --messages N --json` -> `{thread:{…, activeRunId, pendingRequestCount, archived, worktreePath}, messages:[{role, runId, text}]}`.
- onnxruntime-node (app.asar) loads Silero v5 and legacy ONNX models inside `worker_threads` under the app's Electron runtime; the app already runs ONNX in a `utilityProcess` (`src/helpers/onnxWorkerClient.js`) — reuse that pattern.
- WebCodecs `AudioEncoder`/`AudioDecoder` Opus 48 kHz mono+stereo supported in a hidden `file://` BrowserWindow (Electron 43); not in `data:` URLs (non-secure context).
- `bun build --compile packages/backend/src/main.ts` produces a working 64 MB binary.
- Soniox: realtime `stt-rt-v6`, async `stt-async-v6`, REST flow per docs (see STT-3).
- NM uses speaker anchors for mono parts > 0 (it is a port, not a new algorithm).
