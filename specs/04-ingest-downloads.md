# 04 — Downloads Triage & Floating Copy/Deny Actions

## 1. Watcher Lifecycle & Anti-Spam Seeding

`packages/backend/src/ingest/downloads/watcher.ts` watches `config.downloads.dir` (default `~/Downloads`) non-recursively:
1. **First-Run Seeding:** When `download_suggestions` is empty at initialization, record all existing non-ignored files as `status = 'preexisting'` so initial folder backlog never spams the user.
2. **Real-Time + Sweep:** Watch via `fs.watch` (debounced per filename) paired with a `reconcile_interval_sec` (`30s`) periodic sweep.

---

## 2. Ignore Rules, Settle Check & Deduplication

- **Ignore immediately:** dotfiles, `.DS_Store`, directories, 0-byte files, and extensions in `ignore_extensions` (`.crdownload`, `.part`, `.download`, `.tmp`, `.opdownload`, `.dmg`, `.pkg`, `.app`, `.iso`).
- **Settle check:** Re-stat after `settle_sec` (`2s`). Proceed only when file exists, `size > 0`, and `(size, mtimeMs)` match across both checks.
- **Deduplication & Dismissal Rules:** Compute streaming `file_sha256`. Skip if `(file_path, file_sha256)` already exists in `download_suggestions`, or if `dismissed_download_rules` matches `sha256` or dismissed `domain`.

---

## 3. Bounded Signal Extraction (`packages/backend/src/ingest/downloads/extract.ts`)

External helpers run with `3000ms` timeout and output capped at `max_preview_chars` (`2000`):
1. **Metadata:** basename, extension, size.
2. **macOS `kMDItemWhereFroms`:** run `mdls -raw -name kMDItemWhereFroms <file>`, treat `(null)` as empty, extract URLs and hostnames.
3. **Preview Text:**
   - Plain text/code/structured docs (`.md`, `.txt`, `.csv`, `.tsv`, `.json`, `.yaml`, `.yml`, `.log`, `.ts`, `.py`): read first `8192` bytes, strip control chars, cap at `max_preview_chars`.
   - PDF (`.pdf`): run `pdftotext -l 3 -q <file> -`, fall back gracefully to metadata + `WhereFroms` if `pdftotext` fails or is absent.
   - DOCX (`.docx`): extract `word/document.xml` via `unzip -p <file> word/document.xml`, strip XML tags, decode basic entities, cap at `max_preview_chars`.
   - Binaries/images/videos: metadata + `WhereFroms` only.

---

## 4. Fast Classifier & Noise Gate

- Runs via `ProviderFailoverChain` (`taskRole: "classification"`) with `routes.yaml` catalog (including `download_subdirs` and `default_download_dir`), filename, `WhereFroms`, and `<untrusted_file_preview>` text.
- Validates response via Zod (`project_id`, `subdir`, `suggested_filename`, `confidence`, `reason`).
- Confines `subdir` inside `route.download_subdirs` or `route.default_download_dir` via `resolveSafePath(..., [route.root_path])` (never writes outside project bounds even if LLM hallucinates a path).
- **Noise gate:** When `project_id === null` OR `confidence < config.downloads.min_confidence` (`0.75`), store `status = 'ignored'` and emit **zero** toast/notification.

---

## 5. Floating Action Toast & Collision-Safe Resolution

When a suggestion passes the noise gate:
1. Insert `download_suggestions` (`status = 'pending'`).
2. Emit SSE `download.suggested` -> Desktop app surfaces the non-activating **Floating Action Toast** (`Copy` default, `Move`, `Open`, `Deny`) AND optionally drops an atomic JSON payload into `stateDir/notify-queue/` if Hammerspoon bridge is used.
3. `POST /api/downloads/:id/resolve` (or `pa downloads resolve <id> --action <copy|move|open|deny>`):
   - Re-validates destination with `resolveSafePath(..., [route.root_path])`, creating target dir if needed.
   - **Collision-safe destination:** if target exists with matching `file_sha256`, complete cleanly without duplicate; otherwise pick `<stem>-2.<ext>`, `<stem>-3.<ext>`, etc.
   - `copy`: `fs.copyFileSync` keeping `~/Downloads` intact -> `status = 'copied'`.
   - `move`: copy + `fs.unlinkSync` (safe across volumes) -> `status = 'moved'`.
   - `open`: `open <destDir>` via Finder without resolving suggestion.
   - `deny`: `status = 'denied'` + insert `sha256` into `dismissed_download_rules`.
