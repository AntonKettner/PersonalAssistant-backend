# 04 — Downloads Triage & Floating Copy/Move/Deny

## 1. Watcher Lifecycle & Hash-Free Seeding

`packages/backend/src/ingest/downloads/watcher.ts` watches `config.downloads.dir` (default `~/Downloads`) non-recursively when `config.downloads.enabled === true`:

1. **First-Run Seeding (`kv_state('downloads_seeded')`):**
   - If `'downloads_seeded'` is unset, scan existing entries using `lstatSync` and insert valid regular files as `status = 'preexisting'` storing `(file_path, file_size, file_mtime_ms)` **without** computing SHA-256 hashes (keeps cold-start instant even with gigabytes in Downloads). Set `downloads_seeded = '1'`.
2. **Watch + Sweep:**
   - `fs.watch(downloadsDir)` debounced per filename + periodic sweep every `reconcile_interval_sec` (`30s`).

---

## 2. Ignore Filter, Symlink Rejection, Settle & Dedupe

1. **Type & Ignore Check (`lstatSync`):**
   - Reject symlinks (`isSymbolicLink()`), directories, FIFOs, sockets, dotfiles, `.DS_Store`, 0-byte files, and extensions matching `ignore_extensions` (`.crdownload`, `.part`, `.download`, `.tmp`, `.opdownload`, `.dmg`, `.pkg`, `.app`, `.iso`).
2. **Settle Check:**
   - Stat `(size1, mtimeMs1)`, wait `settle_sec` (`2s`), re-stat `(size2, mtimeMs2)`. Proceed only if regular file still exists with `size2 > 0`, `size1 === size2`, and `mtimeMs1 === mtimeMs2`.
3. **Hashing & Suppression:**
   - Compute streaming `file_sha256` after settle.
   - Skip if `(file_path, file_size, file_mtime_ms)` already exists in `download_suggestions`.
   - Check if any prior row in `download_suggestions` has `file_sha256 = ? AND status = 'denied'` — if so, silently record `status = 'denied'` and emit nothing. (Files previously `'moved'` that are downloaded again later re-evaluate normally.)

---

## 3. Bounded Signal Extraction (`packages/backend/src/ingest/downloads/extract.ts`)

1. **File Metadata:** basename, lowercase extension, byte size.
2. **macOS `kMDItemWhereFroms`:** `mdls -raw -name kMDItemWhereFroms -- <absPath>` (`3s` timeout); treats `(null)` as empty; extracts normalized hostnames + path prefixes.
3. **Text Preview (`max_preview_chars = 2000`):**
   - Text/code files (`.md`, `.txt`, `.csv`, `.tsv`, `.json`, `.yaml`, `.yml`, `.log`, `.ts`, `.py`): read first `8192` bytes, strip control chars, truncate to `2000` chars.
   - `.pdf` / `.docx` / `.rtf`: invoke **`macos-helper extract-text <absPath> --max-chars 2000`** (`3s` timeout, native Apple `PDFKit` + `NSAttributedString` with zero `pdftotext`/`unzip` zip-bomb exposure). Falls back to metadata + `WhereFroms` on failure.
   - Images/videos/archives/other binaries: metadata + `WhereFroms` only.

---

## 4. Shared Classification & Noise Gate

1. **Deterministic Pre-Filter:** Match normalized `WhereFroms` against `route.domains` (`host` or `host/pathPrefix`) and filename tokens against `route.keywords` / `route.people` / `route.tags`. Unique strong hits resolve deterministically (`confidence = 1.0`) without spending LLM quota.
2. **LLM Classification (`roles.default`):** If not uniquely matched, run `complete("default", "classification", prompt, DownloadClassSchema)` with `<untrusted_file_preview>`.
3. **Confinement & Inclusive Noise Gate:**
   - Resolve destination subdir strictly within `route.download_subdirs` or fallback `route.default_download_dir` via `resolveSafePath(..., [route.root_path])`, and sanitize `suggested_filename` to `path.basename` (forbidding leading `.` and `/`).
   - If `project_id === null` OR `confidence < config.downloads.min_confidence` (`0.75`): record `status = 'ignored'` and emit **zero** notification (`>= 0.75` passes).

---

## 5. Floating Toast Actions & Atomic Publish

Pending suggestions (`status = 'pending'`) emit SSE `inbox.updated` -> Desktop App displays the compact non-activating **Floating Action Toast** (`Copy` default, `Move`, `Deny`) and lists the item in **Inbox**:

1. **Claim & Re-Verify:** Atomically claim the `pending` suggestion in SQLite (`status = 'pending'` -> resolving), `lstatSync` the source (rejecting symlinks), and recompute `file_sha256` (abort with error if file vanished or changed on disk).
2. **`Copy` (default):** Stream/copy to unique temp file inside target dir, check collision: if target filename exists with identical `file_sha256`, complete cleanly without duplicating; otherwise pick `<stem>-2.<ext>`, `<stem>-3.<ext>` via atomic `fs.linkSync` / `openSync(..., O_CREAT | O_EXCL)` (no TOCTOU overwrite). Keeps `~/Downloads` file untouched; sets `status = 'copied'`, `resolved_path`.
3. **`Move`:** On same filesystem, attempt atomic non-overwriting publish (`linkSync` + `unlinkSync`, picking `-2` on `EEXIST`); across volumes (`EXDEV`), perform verified copy to temp file + `O_EXCL` publish -> verify destination `file_sha256` -> unlink source. Sets `status = 'moved'`, `resolved_path`.
4. **`Deny`:** Sets `status = 'denied'`; future matches by `file_sha256` remain silent automatically.
