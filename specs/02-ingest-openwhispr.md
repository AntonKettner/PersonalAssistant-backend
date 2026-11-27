# 02 — OpenWhispr Ingest, Stop Detection, Routing & Opus Synthesis

## 1. OpenWhispr Read-Only Contract

OpenWhispr stores dictations and meeting recordings in a WAL-mode SQLite database (`~/Library/Application Support/open-whispr/transcriptions.db`). PersonalAssistant **never writes** to this database.

- Open with `new Database(dbPath, { readonly: true })` and `PRAGMA busy_timeout = 3000`.
- **Startup Schema Verification:** Query `PRAGMA table_info(notes)`, `PRAGMA table_info(folders)`, and `PRAGMA table_info(speaker_mappings)`. Assert presence of required columns:
  - `folders`: `id`, `name`, `deleted_at`
  - `notes`: `id`, `title`, `content`, `enhanced_content`, `transcript`, `note_type`, `folder_id`, `client_note_id`, `participants`, `created_at`, `updated_at`, `deleted_at`
  - `speaker_mappings`: `note_id`, `speaker_id`, `display_name`
  Fail fast with a descriptive `SchemaMismatchError` if OpenWhispr removes or renames any required column.

### Folder & Note Query

1. Resolve target folder IDs by matching `folders.name = config.openwhispr.meetings_folder` (plus any custom folder names configured in `route.openwhispr_folders`) where `deleted_at IS NULL`.
2. Query active notes across **all** `note_type` values (`meeting`, `personal`, etc.) inside those folders (`deleted_at IS NULL`) because real meetings can exist with either `note_type = 'meeting'` or `note_type = 'personal'`.
3. Fetch `speaker_mappings` rows for each candidate `note_id` to build a `Map<speaker_id, display_name>`.

---

## 2. Stop-Detection State Machine

OpenWhispr has no external `onStop` webhook. Finalization is detected reliably from disk state:

```text
  [Hash changed or unseen note] ──► status = 'active', last_seen_change_at = now
                                          │
                                          ▼ (poll every poll_interval_sec)
                        wordCount >= min_words AND
                        (now - last_seen_change_at) >= quiet_window_sec AND
                        no live recording PID in sidecar-pids/
                                          │
                                          ▼
                            acquire lock('note:' + note_id)
                            status = 'processing', attempts += 1
                                          │
                 ┌────────────────────────┼────────────────────────┐
                 ▼                        ▼                        ▼
        [Routed >= min_conf]     [Conf < min_conf / null]   [Transient failure]
                 │                        │                        │
                 ▼                        ▼                        ▼
      Save raw + run Opus      Stage inbox + triage item    backoff (60s, 300s, 900s)
      status = 'done'          status = 'needs_triage'      if attempts >= max_attempts:
                                                            status = 'failed' + notify
```

### Key Safeguards

- **Live PID Check (No Wedging on Stale Files):** Scan `sidecar_pids_dir`. For each file containing a numeric PID, test liveness via `process.kill(pid, 0)`. Only consider a recording active if the OS confirms the PID exists (`EPERM` counts as alive; `ESRCH` is stale and ignored).
- **Idempotency on Subsequent Edits:** Compute `transcript_sha256 = sha256(transcript)` and `content_sha256 = sha256(title + "\n" + content + "\n" + (enhanced_content ?? ""))`. Skip when `status === 'done'` and both hashes match `state.db`. When the user later edits notes or appends audio to an existing `note_id`, re-enter `active` -> wait quiet window -> update the existing output file matched via `openwhispr_id` frontmatter instead of creating duplicates.
- **Retry Cap:** Failures increment `attempts` and set `next_retry_at = now + backoffSec`. Once `attempts >= max_attempts` (default `3`), transition to `status = 'failed'` and emit a Hammerspoon error notification so subscription quota is never drained in a loop.

---

## 3. Transcript Rendering (`src/ingest/openwhispr/render.ts`)

1. Parse `notes.transcript`:
   - Expected OpenWhispr format: JSON array of segments `[{ text, source, timestamp, speaker }]`.
   - Map `source === "mic"` to `config.self_label` (default `"Me"`); otherwise resolve `speaker_mappings.get(seg.speaker)` -> formatted fallback (`Speaker 1`, `Speaker 2`, ... preserving order of appearance).
   - **Coalesce adjacent segments** from the same resolved speaker within `5.0` seconds into clean paragraphs tagged with the starting `[MM:SS]` (or `[HH:MM:SS]` if `>= 3600s`) timestamp.
   - **Graceful Degradation:** If `transcript` is malformed JSON or plain text, fall back to raw plain-text rendering without crashing the pipeline.
2. Calculate total word count across `content` + rendered transcript to enforce `min_words`.
3. Render Markdown with deterministic YAML frontmatter:
   ```yaml
   ---
   openwhispr_id: 42
   client_note_id: "..."
   folder: Meetings
   created_at: "2026-11-27T13:20:22Z"
   updated_at: "2026-11-27T15:24:53Z"
   routed_project: example-research
   routing_confidence: 0.96
   participants:
     - Me
     - Alice
   ---
   ```
   Followed by `## Notes` (if `content` is non-empty), `## OpenWhispr Summary` (if `enhanced_content` is non-empty), and `## Transcript`.

---

## 4. 3-Tier Hybrid Router (`src/core/router.ts`)

1. **Tier 1 — Deterministic (`confidence = 1.0`)**
   - Match if note belongs to a project-specific `openwhispr_folders` entry.
   - Or match explicit tag `[tag]` / `#tag` (matching `route.id` or `route.tags`) anywhere in `note.title` or the first 3 lines of `note.content`.
   - Also extract a deterministic `slug` if `[tag] My Topic` gives a custom title; otherwise let Tier 2/3 generate a descriptive slug when title is `"Untitled Note"` or `"New note"`.
2. **Tier 2 — LLM Classifier (Claude Sonnet via `LlmClient`)**
   - Construct bounded prompt context:
     - Route catalog summary (`id`, `name`, `people`, `keywords`, `tags`, `instructions`)
     - Note `title`, `content` (up to 1,500 chars), and 3 bounded slices of rendered transcript: start `1,500` chars, middle `1,000` chars, end `1,500` chars wrapped in `<untrusted_transcript>` delimiters.
   - Require strict JSON response validated by Zod:
     ```ts
     {
       project_id: string | null,
       confidence: number, // 0..1
       slug: string,       // kebab-case 2-5 words, never "untitled-note"
       participants: string[],
       one_line_summary: string,
       draft_todos: { title: string, owner?: string, priority?: string }[],
       draft_timeline: { date_label: string, event: string }[],
       candidate_project_ids: string[],
       suggested_new_folder_slug: string,
       reason: string,
     }
     ```
3. **Tier 3 — Low Confidence Gate & Interactive Triage (`src/core/triage.ts`)**
   - Triggers whenever `project_id === null` OR `confidence < config.router.min_confidence` (default `0.85`).
   - Writes staged Markdown + metadata JSON to `~/.local/state/personal-assistant/inbox/<YYYY-MM-DD>-note-<id>.md`.
   - Inserts a `triage_items` record (`status = 'pending'`).
   - Dispatches an interactive triage thread (via `t3_webhook` when enabled, or Hammerspoon notification + `pa triage list` / `pa triage apply` CLI):
     - Shows the 1-paragraph summary, detected participants, draft to-dos, and draft timeline.
     - Offers 4 concrete actions:
       - **`[A]` Attach to existing project:** picks an existing `route.id` (highlighting top `candidate_project_ids`) and runs full synthesis immediately.
       - **`[B]` Create new folder under `privat_root` (`~/Privat/<Name>/`):** scaffolds `.meetings/`, `.meetings/downloads/`, `.todos/README.md`, `.meetings/timeline.md`, `README.md`, and `.gitignore`, registers the new route atomically via `saveRoutes()`, then executes synthesis + raw archive.
       - **`[C]` Initialize new Git repository:** creates directory under `privat_root` or `projects_root`, runs `git init -b main`, adds `.gitignore` ignoring `.meetings/downloads/`, scaffolds structure, registers route in `routes.yaml`, and processes the note.
       - **`[D]` Standalone Personal Note:** writes formatted note + to-dos directly to `<privat_root>/Personal/meetings/` without modifying `routes.yaml`.

---

## 5. Opus Synthesis & Safe Task/Timeline Updates (`src/core/executor.ts`)

Once routed to a target `ProjectRoute`:

1. **Pre-Flight Safety Checks:**
   - Resolve `rawDir`, `notesDir`, `todosPath`, and `timelinePath` through `resolveSafePath(p, [route.root_path])`.
   - Verify `rawFilePath` (`<rawDir>/YYYY-MM-DD-<slug>.md`) passes `assertRawPathGitSafe(rawFilePath, route.root_path, route.allow_tracked_raw)`.
   - Write the raw transcript Markdown atomically.
2. **Backup Snapshot:**
   - Copy existing `todosPath`, `timelinePath`, and any matched existing `notesDir` file (by `openwhispr_id` frontmatter) into `~/.local/state/personal-assistant/backups/<run_id>/`.
3. **Opus Execution via `AgentExecutor`:**
   - **Mode `t3_webhook`:** Sends signed JSON payload `{ event: "meeting_synced", project_route, raw_transcript_path, target_paths, summary_hint, transcript_excerpt }` to T3 Code webhook so an interactive `Claude Opus 5.5` thread handles the repo synthesis and remains open for user follow-up.
   - **Mode `claude_cli` (headless fallback):** Runs `claude -p --model <synthesis_model> --permission-mode acceptEdits --allowedTools Read,Edit,Write,Glob,Grep` with `cwd = route.root_path` and `buildClaudeEnv()` (`ANTHROPIC_API_KEY` stripped in subscription mode). Note: `Bash` is intentionally excluded from `--allowedTools` to enforce safety on untrusted transcripts.
4. **Prompt Contract for Opus:**
   - Read existing `todos_path`, `timeline_path`, `README.md`, and recent notes in `notes_dir` before editing.
   - Resolve relative dates (*"next Tuesday"*, *"by Friday"*) against the meeting's `created_at` date.
   - Create or update `YYYY-MM-DD-<slug>.md` in `notes_dir` (preserving `openwhispr_id` frontmatter) containing:
     1. Metadata (Date, Participants, Source Raw File, Route Confidence)
     2. Executive Summary & Decisions
     3. Timeline & Concrete Dates (synced with `timeline_path`)
     4. Extracted To-dos (owner, priority, due date)
     5. `## Task & Timeline Updates Applied` — an explicit audit table (`Target File | Change | Evidence Quote / Timestamp`) listing every modification made to `todos_path` and `timeline_path`.
   - Update `todos_path` (mark completed items `[x]` with date + meeting note link; append new tasks to the appropriate section; adjust priorities only when explicitly stated in the call) and update `timeline_path`.
5. **Completion:**
   - Mark `note_sync_state.status = 'done'`, store `raw_output_path` and `note_output_path`, emit Hammerspoon notification, and pass a compact summary to Talk-Back (respecting active-call mute).
