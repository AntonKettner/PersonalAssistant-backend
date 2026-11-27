# 03 — OpenWhispr Meeting Sync, Hybrid Routing & Interactive Triage

## 1. Read-Only SQLite Contract (`packages/backend/src/ingest/openwhispr/db.ts`)

- Open `config.openwhispr.db_path` strictly with `new Database(dbPath, { readonly: true })` and `PRAGMA busy_timeout = 3000`.
- **Startup Schema Check:** Query `PRAGMA table_info` for `folders`, `notes`, and `speaker_mappings` and verify presence of required columns:
  - `folders`: `id`, `name`, `deleted_at`
  - `notes`: `id`, `title`, `content`, `enhanced_content`, `transcript`, `note_type`, `folder_id`, `client_note_id`, `participants`, `created_at`, `updated_at`, `deleted_at`
  - `speaker_mappings`: `note_id`, `speaker_id`, `display_name`
- **Folder & Note Query:** Resolve folder IDs matching `config.openwhispr.meetings_folder` (default `"Meetings"`) plus all `route.openwhispr_folders` where `deleted_at IS NULL`. Fetch notes across **all** `note_type` values (`meeting`, `personal`, etc.) inside those folders where `deleted_at IS NULL`, joined with `speaker_mappings` per `note_id`.

---

## 2. Stop-Detection State Machine (`packages/backend/src/ingest/openwhispr/watcher.ts`)

1. Compute `transcript_sha256 = sha256(note.transcript ?? "")` and `content_sha256 = sha256(note.title + "\n" + note.content + "\n" + (note.enhanced_content ?? ""))`.
2. If `state.status === 'done'` (or `'needs_triage'`) and both hashes match `state.db`, skip.
3. If unseen or hashes changed: upsert `status = 'active'`, `last_seen_change_at = now`.
4. Eligible to process when ALL hold:
   - `wordCount >= config.openwhispr.min_words` (default `50`)
   - `now - last_seen_change_at >= config.openwhispr.quiet_window_sec * 1000`
   - No live PID in `config.openwhispr.sidecar_pids_dir` (verify each numeric PID file via `process.kill(pid, 0)` so crashed/stale PID files never block sync)
   - `next_retry_at === null || now >= next_retry_at`
5. Acquire lease lock `note:<id>`. Transition `status = 'processing'`, increment `attempts`.
6. Failure policy: exponential backoff (`60s`, `300s`, `900s`). When `attempts >= max_attempts`, mark `status = 'failed'`, store `last_error`, emit SSE alert (`meeting.status`), and stop retrying until user clicks Retry in the UI.

---

## 3. Markdown Transcript Renderer (`packages/backend/src/ingest/openwhispr/render.ts`)

- Parse `notes.transcript` JSON array `[{ text, source, timestamp, speaker }]`.
- Resolve `source === "mic"` -> `config.self_label`; otherwise `speaker_mappings.get(speaker)` -> ordered label `Speaker 1`, `Speaker 2`, etc.
- Coalesce consecutive chunks by the same speaker within `5.0` seconds; format `[MM:SS]` (or `[HH:MM:SS]` for calls >= 1 hour).
- Degrade gracefully to plain text if `transcript` is malformed JSON or plain text.
- Render deterministic YAML frontmatter containing `openwhispr_id`, `client_note_id`, `folder`, `created_at`, `updated_at`, `routed_project`, `routing_confidence`, `participants`, followed by `## Notes`, `## OpenWhispr Summary` (if present), and `## Transcript`.

---

## 4. 3-Tier Hybrid Router (`packages/backend/src/core/router.ts`)

1. **Tier 1 (Deterministic, confidence `1.0`):** Matches `route.openwhispr_folders` or explicit `[tag]` / `#tag` in `title` or first 3 lines of `content`.
2. **Tier 2 (LLM Classifier via `ProviderFailoverChain`):** Sends `routes.yaml` summary, `title`, `content` (<= 1,500 chars), and 3 bounded slices of rendered transcript (start `1,500`, mid `1,000`, end `1,500` chars) inside `<untrusted_transcript>` tags. Validates strict JSON output via Zod (`project_id`, `confidence`, `slug`, `participants`, `one_line_summary`, `draft_todos`, `draft_timeline`, `candidate_project_ids`, `suggested_new_folder_slug`, `reason`).
3. **Tier 3 (Confidence Gate `< config.router.min_confidence` or `project_id === null`):**
   - Stage rendered transcript to `stateDir/inbox/<YYYY-MM-DD>-note-<id>.md`.
   - Insert `triage_items` row (`status = 'pending'`) and mark `note_sync_state.status = 'needs_triage'`.
   - Emit SSE `triage.created` -> Desktop app shows the **Meetings & Triage** badge + Floating Action Toast (`[Open Triage]`), and optionally fires `t3_webhook`.

---

## 5. Opus Synthesis & Safe Task/Timeline Updates (`packages/backend/src/core/executor.ts`)

When a note resolves to a `ProjectRoute`:
1. **Path & Git Safety:** Resolve `rawDir`, `notesDir`, `todosPath`, `timelinePath` via `resolveSafePath(..., [route.root_path])`. Verify `rawFilePath` (`<rawDir>/YYYY-MM-DD-<slug>.md`) passes `assertRawPathGitSafe(rawFilePath, route.allow_tracked_raw)`. Write raw transcript atomically.
2. **Pre-Edit Backup:** Copy existing `todosPath`, `timelinePath`, and any matched note in `notesDir` (`openwhispr_id` frontmatter) into `stateDir/backups/<run_id>/`.
3. **Execution (Prioritizing Anthropic Opus 5.5 / T3 Webhook):**
   - If `t3_webhook?.enabled === true`: POST HMAC-SHA256 signed payload `{ event: "meeting_synced", route, raw_transcript_path, target_paths, summary_hint, transcript_excerpt }` so an interactive T3 Code Opus thread executes the update and stays open.
   - Otherwise execute synthesis via **`ProviderFailoverChain` with `taskRole: "synthesis"`**:
     - Note: in default config (`google` -> `anthropic-opus` -> `codex`), or directly prioritizing Opus when configured for synthesis (`strictOpus: true` prefers `claude_cli` with `claude-opus-5-5` first, failing over to `codex` if Opus is unavailable, while general classification/cleanup hits `google` first and fails over to `anthropic-opus` first). Let's specify both cleanly: `synthesis` honors user requirement *"Opus for meeting summaries/tasks, and whenever Google runs out of firepower fail over to Anthropic Opus 5.5 first"*:
       - `synthesis` invokes `claude-opus-5-5` (`strictOpus: true`, `--permission-mode acceptEdits --allowedTools Read,Edit,Write,Glob,Grep` — NO `Bash`, `ANTHROPIC_API_KEY` stripped in subscription mode), failing over to `codex` if unavailable.
       - All high-volume / Google-backed calls (`classification`, `dictation_cleanup`, `speech_distill`, `download_classify`) use the ordered chain `google` -> `anthropic-opus` (`claude-opus-5-5` FIRST) -> `codex`.
   - Synthesis writes `YYYY-MM-DD-<slug>.md` in `notesDir` with `Metadata`, `Executive Summary & Decisions`, `Timeline & Concrete Dates` (resolving relative dates against `created_at`), `New To-dos`, and `## Task & Timeline Updates Applied` audit table, and updates `todosPath` + `timelinePath`.

---

## 6. Interactive Triage Resolution (`packages/backend/src/core/triage.ts`)

Supports 4 concrete actions triggered from the Desktop App UI, T3 thread, or `pa triage apply`:
- **`[A]` Attach to Existing Project (`project_id`):** Runs synthesis immediately against selected `ProjectRoute`.
- **`[B]` Create Folder in `privat_root` (`~/Privat/<Name>/`):** Validates `<Name>` with `resolveSafePath(..., [config.privat_root])`, scaffolds `.meetings/`, `.meetings/downloads/`, `.todos/README.md`, `.meetings/timeline.md`, `README.md`, and `.gitignore`, atomically adds route via `saveRoutes()`, and runs synthesis.
- **`[C]` Initialize New Git Repo (`<Name>`, under `privat_root` or `projects_root`):** Creates directory, runs `git init -b main`, writes `.gitignore` ignoring raw transcripts directory, scaffolds structure, registers route atomically in `routes.yaml`, and runs synthesis.
- **`[D]` Personal Note:** Writes formatted note + to-dos into `<privat_root>/Personal/meetings/` without modifying `routes.yaml`.
