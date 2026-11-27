# 04 — Downloads Triage & Floating Copy/Move/Deny

## 1. Watcher Lifecycle & Hash-Free Seeding

When `config.downloads.enabled === true`, `packages/backend/src/ingest/downloads/watcher.ts` watches `config.downloads.dir` (default `~/Downloads`) non-recursively:

1. **First-Run Seeding (`kv_state('downloads_seeded')`):** When unset, scan existing entries with `lstatSync` and record valid regular files as `status = 'preexisting'` using `(file_path, file_size, file_mtime_ms)` **without** hashing file contents. Set `downloads_seeded = '1'`.
2. **Watch + Periodic Sweep:** `fs.watch(downloadsDir)` debounced per filename + periodic reconciliation sweep every `reconcile_interval_sec` (`30s`).

---

## 2. Ignore Filter, Symlink Rejection, Settle & Dedupe

1. **Type & Ignore Rules (`lstatSync`):** Reject symlinks (`isSymbolicLink()`), directories, FIFOs, sockets, dotfiles, `.DS_Store`, 0-byte files, and `ignore_extensions` (`.crdownload`, `.part`, `.download`, `.tmp`, `.opdownload`, `.dmg`, `.pkg`, `.app`, `.iso`).
2. **Settle Check:** Re-stat after `settle_sec` (`2s`). Proceed only if still a regular file with `size > 0` and unchanged `(size, mtimeMs)`.
3. **Hash & Suppression:** Compute streaming `file_sha256`. Skip if `(file_path, file_size, file_mtime_ms)` already exists in `download_suggestions`, OR if any row has `file_sha256 = ? AND status = 'denied'`. (Re-downloaded files that were previously `'moved'` re-evaluate normally.)

---

## 3. Bounded Signal Extraction (`packages/backend/src/ingest/downloads/extract.ts`)

1. **Metadata:** basename, lowercase extension, byte size.
2. **macOS `kMDItemWhereFroms`:** `mdls -raw -name kMDItemWhereFroms -- <absPath>` (`3s` timeout); treats `(null)` as empty; extracts normalized URL hostnames + path prefixes.
3. **Preview Extraction (`max_preview_chars = 2000`):**
   - Plain text/code (`.md`, `.txt`, `.csv`, `.tsv`, `.json`, `.yaml`, `.yml`, `.log`, `.ts`, `.py`): read first `8192` bytes, strip control chars, cap at `2000` chars.
   - `.pdf` / `.docx` / `.rtf`: **pre-check `size <= 25 MB`**; if within limit, invoke `macos-helper extract-text <absPath> --max-chars 2000` (`3s` `SIGKILL` timeout). If oversized, failed, or binary, fall back to metadata + `WhereFroms` only.

---

## 4. Shared Classification & Noise Gate

1. **Deterministic Pre-Filter:** Run Tier-1 `domains` / unique `tag` match via shared `core/router.ts`; pass `people` and `keywords` as Tier-2 hints.
2. **LLM Classification (`untrusted_content`, `15_000ms` deadline):** Call `complete("untrusted_content", "classification", prompt, DownloadClassSchema, 15_000)` using `<untrusted_file_preview>` delimiters. If `untrusted_content` is cooling down, skip/defer cleanly for next sweep.
3. **Confinement & Inclusive Noise Gate:**
   - Validate `project_id` against `routes.yaml` and confine `subdir` to `route.download_subdirs` or `route.default_download_dir` via `resolveSafePath(..., [route.root_path])`.
   - Sanitize `suggested_filename` via `path.basename` (forbid leading `.`), forcing preservation of the original source extension.
   - If `project_id === null` or `confidence < config.downloads.min_confidence` (`0.75`), record `status = 'ignored'` with **zero** toast/notification (`>= 0.75` passes).

---

## 5. Floating Toast Actions & Atomic Publish

Pending suggestions (`status = 'pending'`) emit SSE `inbox.updated` -> Desktop App displays the compact **Floating Action Toast** (`Copy` default, `Move`, `Deny`) and lists the item in **Inbox**.

`POST /api/downloads/:id/resolve` (`DownloadResolveSchema: copy | move | deny`):
1. **In-Memory Claim & Re-Verify:** Acquire in-memory claim for suggestion ID (no `'resolving'` SQLite status), confirm SQLite status is `'pending'`, `lstatSync` source (reject symlinks), and recompute `file_sha256` against recorded hash (abort `failed` on vanish/mismatch).
2. **`copy` (preserves quarantine xattrs intentionally):** Write to unique temp file inside target dir, check collision: if target filename exists with identical `file_sha256`, delete temp and mark `'copied'` cleanly; else pick `<stem>-2.<ext>` published via exclusive `O_CREAT | O_EXCL` / `linkSync` (never clobbers existing files). Keeps `~/Downloads` intact.
3. **`move`:** Try atomic `linkSync` on same filesystem (picking `-2` on `EEXIST`) -> verify destination & re-verify source `file_sha256` -> `unlinkSync`; across volumes (`EXDEV`), verified temp copy + `O_EXCL` publish + verify destination `file_sha256` -> re-verify source `file_sha256` -> `unlinkSync`. Mark `'moved'`, storing `resolved_path`.
4. **`deny`:** Set `status = 'denied'`; future files matching `file_sha256` remain suppressed silently.
