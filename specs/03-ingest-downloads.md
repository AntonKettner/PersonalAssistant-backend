# 03 — Downloads Triage & Hammerspoon Copy/Deny UX

## 1. Watcher Lifecycle & Seeding

The Downloads watcher (`src/ingest/downloads/`) monitors `config.downloads.dir` (default `~/Downloads`) non-recursively:

1. **First-Run Seeding (Anti-Spam Guarantee):**
   - If `download_suggestions` in `state.db` is empty when the watcher initializes, scan existing files in `~/Downloads` and insert them as `status = 'preexisting'` (`confidence = 0`). Existing cluttered downloads never trigger notifications.
2. **Real-Time + Reconciliation Loop:**
   - Primary trigger: `fs.watch(downloadsDir)` debounced per filename.
   - Safety net: periodic sweep every `reconcile_interval_sec` (default `30s`) to catch missed FSEvents or files that finished settling.

---

## 2. Ignore Filter & Settle Verification

Ignore immediately (do not suggest, record as `ignored` only if persistent or skip ephemeral temp names):
- Dotfiles (name starts with `.`) and `Icon\r` / `.DS_Store`.
- Directories (for `.app` bundles or unzipped folders; `.app` matches ignore extensions).
- Files whose extension (case-insensitive) is in `config.downloads.ignore_extensions`: `.crdownload`, `.part`, `.download`, `.tmp`, `.opdownload`, `.dmg`, `.pkg`, `.app`, `.iso`.
- Zero-byte files (`size === 0`).

### Settle Check

Browser downloads often move/rename or append in chunks. Before extracting signals:
1. Record `(size1, mtimeMs1)` via `fs.stat`.
2. Wait `config.downloads.settle_sec` (default `2s`).
3. Re-stat `(size2, mtimeMs2)`. Only proceed if the file still exists, `size2 > 0`, `size1 === size2`, and `mtimeMs1 === mtimeMs2`.

---

## 3. Deduplication & Dismissal Suppression

Compute `file_sha256` (streaming SHA-256) and check before invoking any LLM:
1. Skip if `(file_path, file_sha256)` already exists in `download_suggestions`.
2. Check `dismissed_download_rules`:
   - If `pattern_type = 'sha256'` matches `file_sha256` -> record `denied` silently (even if re-downloaded under `(1)` suffix).
   - If `pattern_type = 'domain'` matches the extracted `WhereFroms` hostname and `project_id IS NULL` -> skip silently.

---

## 4. Fast Local Signal Extraction (`src/ingest/downloads/extract.ts`)

All external tools run with strict timeouts (`3000ms`) and bounded output size (`max_preview_chars = 2000`):

1. **File Metadata:** basename, extension, byte size.
2. **macOS `kMDItemWhereFroms`:**
   - Run `mdls -raw -name kMDItemWhereFroms <filePath>`.
   - Parse plist/array string output, cleanly treating `(null)` as empty. Extract URLs and hostnames (strong signal for organization/GitHub/university URLs).
3. **Bounded Text Preview:**
   - **Plain text / code / docs (`.md`, `.txt`, `.csv`, `.tsv`, `.json`, `.yaml`, `.yml`, `.log`, `.ts`, `.py`):** read first `8192` bytes, strip non-printable control chars, truncate to `max_preview_chars`.
   - **PDF (`.pdf`):** run `pdftotext -l 3 -q <filePath> -`, truncate stdout to `max_preview_chars`. If `pdftotext` is unavailable or fails, continue with filename + `WhereFroms`.
   - **DOCX (`.docx`):** extract `word/document.xml` via `unzip -p <filePath> word/document.xml` (bounded timeout), strip XML tags, decode basic entities, truncate to `max_preview_chars`.
   - **Other binaries (images, video, archives):** metadata + `WhereFroms` only; never read binary bytes into prompts.

---

## 5. Fast Classifier & Noise Gate

1. **Deterministic Domain / Filename Hints:**
   - Check `route.domains` against `WhereFroms` URLs and strong unique keywords in filename.
2. **LLM Classification (`classifier_model`, e.g. Sonnet):**
   - Provide `routes.yaml` summary (including `download_subdirs` and `default_download_dir`), filename, size, `WhereFroms` URLs, and `<untrusted_file_preview>` text.
   - Return structured JSON:
     ```ts
     {
       project_id: string | null,
       subdir: string,       // relative dir within project route
       suggested_filename: string,
       confidence: number,   // 0..1
       reason: string,       // <= 12 words for notification subtitle
     }
     ```
3. **Noise Gate:**
   - Validate `project_id` exists in `routes.yaml` and resolve destination directory via `resolveSafePath` against `route.root_path` (confined to `route.download_subdirs` or `route.default_download_dir` — if LLM proposes an unlisted subdir, fall back to `route.default_download_dir`).
   - If `project_id === null` OR `confidence < config.downloads.min_confidence` (default `0.75`):
     - Insert into `download_suggestions` with `status = 'ignored'`.
     - **Emit zero notification.** Staying silent on memes, personal receipts, and unrelated downloads is mandatory for usability.

---

## 6. Hammerspoon Notification Queue & Resolution (`hammerspoon/personal_assistant.lua`)

### Notification Payload (`notify-queue/<id>.json`)

When confidence clears `min_confidence`:
1. Insert `download_suggestions` row with `status = 'pending'`.
2. Write JSON atomically (`.tmp` -> rename, mode `0600`) to `stateDir/notify-queue/<suggestion_id>.json`:
   ```json
   {
     "kind": "download_suggestion",
     "id": "dl_01J...",
     "title": "architecture-notes.pdf",
     "subtitle": "Copy to ~/Privat/example-research/papers/",
     "informativeText": "Matched domain example.edu & keyword workshop",
     "pa_bin": "/path/to/pa"
   }
   ```
   *(Using `pa_bin` resolved at runtime or config avoids brittle PATH assumptions inside Hammerspoon.)*

### Hammerspoon Behavior (`personal_assistant.lua`)

- Retain `hs.pathwatcher` and active notification objects in a **global** `PersonalAssistant` Lua table so Lua's garbage collector never drops callbacks (matching the existing convention in `~/.hammerspoon/init.lua`).
- On new `.json` file in `notify-queue/`: decode JSON, delete the `.json` file immediately to prevent duplicate display, and invoke `hs.notify.new(...)`:
  - `hasActionButton(true)`
  - `actionButtonTitle("Copy")` (default action — preserves original file in `~/Downloads`)
  - `otherButtonTitle("Deny")`
  - `additionalActions({ "Move instead", "Open folder" })`
- Callback maps notification activation type:
  - `hs.notify.activationTypes.actionButtonClicked` -> `pa downloads resolve <id> --action copy`
  - `hs.notify.activationTypes.otherButtonClicked` -> `pa downloads resolve <id> --action deny`
  - `hs.notify.activationTypes.additionalActionClicked`:
    - `"Move instead"` -> `pa downloads resolve <id> --action move`
    - `"Open folder"` -> `pa downloads resolve <id> --action open`
  - Note: Clicking the banner body or letting it dismiss automatically leaves status `pending` (can still be resolved via `pa downloads list` / `pa downloads resolve`).

### `pa downloads resolve <id> --action <copy|move|open|deny>`

1. Look up `suggestion` in `state.db`. Reject if missing or already resolved (`copied`/`moved`/`denied`), except `open` which can open the destination directory.
2. Re-verify `resolveSafePath(destPath, [route.root_path])` and create destination directory (`mkdir -p`) if needed.
3. **Collision-Safe Naming:** If `<destDir>/<filename>` already exists:
   - If SHA-256 matches destination file -> treat as already present without overwriting (`copied` or clean no-op).
   - Otherwise generate `<stem>-2.<ext>`, `<stem>-3.<ext>`, etc. Never overwrite silently.
4. **Execute Action:**
   - `copy`: copy source to unique destination path (`fs.copyFileSync`), keep source in `~/Downloads`, mark `status = 'copied'`.
   - `move`: copy + unlink (handling cross-filesystem moves safely across volumes), mark `status = 'moved'`.
   - `open`: invoke `open <destDir>` (macOS Finder) without resolving as copied unless clicked separately.
   - `deny`: update `status = 'denied'` and insert `sha256` into `dismissed_download_rules` so the file is never re-suggested.
