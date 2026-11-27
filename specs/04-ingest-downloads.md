# 04 — Downloads Triage & Floating Copy/Move/Deny

## 1. Watcher Lifecycle & Hash-Free Per-Dir Seeding

When `config.downloads.enabled === true`, `packages/backend/src/ingest/downloads/watcher.ts` watches `config.downloads.dir` (default `~/Downloads`) non-recursively:

1. **Per-Dir First-Run Seeding (`kv_state('downloads_seeded_dir:<sha256(dir)>')`):** When unset for the resolved watch directory, scan existing entries with `lstatSync` and record valid regular files as `status = 'preexisting'` using `(file_path, file_size, file_mtime_ms)` without hashing contents, then set the key to `'1'`.
2. **Watch + Periodic Sweep:** `fs.watch(downloadsDir)` debounced per filename + periodic sweep every `reconcile_interval_sec` (`30s`).

---

## 2. Ignore Filter, Symlink Rejection, Settle & Dedupe

1. **Type & Ignore Rules (`lstatSync`):** Reject symlinks (`isSymbolicLink()`), directories, FIFOs, sockets, dotfiles, `.DS_Store`, 0-byte files, and `ignore_extensions` (`.crdownload`, `.part`, `.download`, `.tmp`, `.opdownload`, `.dmg`, `.pkg`, `.app`, `.iso`).
2. **Settle Check:** Re-stat after `settle_sec` (`2s`). Proceed only if still a regular file with `size > 0` and unchanged `(size, mtimeMs)`.
3. **Hash & Suppression:** Compute streaming `file_sha256`. Skip if `(file_path, file_size, file_mtime_ms)` already exists in `download_suggestions`, OR if any row has `file_sha256 = ? AND status = 'denied'`. (Re-downloaded files previously `'moved'` re-evaluate normally.)

---

## 3. Bounded Signal Extraction (`packages/backend/src/ingest/downloads/extract.ts`)

1. **Metadata:** basename, lowercase extension, byte size.
2. **macOS `kMDItemWhereFroms`:** `mdls -raw -name kMDItemWhereFroms -- <absPath>` (`3s` timeout); treats `(null)` as empty; extracts normalized URL hostnames + path prefixes.
3. **Preview Extraction (`max_preview_chars = 2000`, `.pdf` + Plain Text Only in v1.0):**
   - Plain text/code (`.md`, `.txt`, `.csv`, `.tsv`, `.json`, `.yaml`, `.yml`, `.log`, `.ts`, `.py`): read first `8192` bytes, strip control chars, cap at `2000` chars.
   - **`.pdf` only:** pre-check `size <= 25 MB`; if within limit, invoke `macos-helper extract-text <absPath> --max-chars 2000` (`3s` `SIGKILL` timeout). All other formats (including `.docx`/`.rtf`, binaries, oversized `.pdf`) classify from metadata + `WhereFroms` only.

---

## 4. Shared Classification & Noise Gate

1. **Deterministic Pre-Filter:** Run Tier-1 `domains` / unique `tag` match via `core/router.ts`; pass `people` and `keywords` as Tier-2 hints.
2. **LLM Classification (`complete("classification", ..., 15_000)` via `TOOL_FREE_PROVIDERS`):** Uses `<untrusted_file_preview>` delimiters (`DownloadClassSchema`, allowing `subdir: null` and `suggested_filename: null` when `project_id === null`). While eligible `TOOL_FREE_PROVIDERS` are cooling down, skip without inserting a row so the next sweep retries; on terminal classification failure, record `status = 'failed'` (preventing endless retry loops).
3. **Confinement & Inclusive Noise Gate:**
   - Validate `project_id` against `routes.yaml` and confine `subdir` to `route.download_subdirs` or `route.default_download_dir` via `resolveSafePath(..., [route.root_path])`.
   - Sanitize `suggested_filename` via `path.basename` (forbid leading `.`), preserving the original source extension.
   - If `project_id === null` or `confidence < config.downloads.min_confidence` (`0.75`), record `status = 'ignored'` (`>= 0.75` passes to `'pending'`).

---

## 5. Floating Toast Actions & Hash-Idempotent Publish

Pending suggestions (`status = 'pending'`) emit `inbox.updated` -> Desktop App displays the **Floating Action Toast** (`Copy` default, `Move`, `Deny`) and lists the item in **Inbox**.

`POST /api/downloads/:id/resolve` (`DownloadResolveSchema: copy | move | deny`):
1. **In-Memory Claim & Re-Verify:** Acquire in-memory claim for suggestion ID, confirm SQLite status is `'pending'`, `lstatSync` source (reject symlinks), and recompute `file_sha256` against recorded hash (mark `'failed'` on vanish/mismatch).
2. **Hash-Idempotent Publish & Quarantine Preservation Invariant (for both `copy` and `move`):**
   - If destination filename already exists with identical `file_sha256`, skip creating a duplicate (for `move`, verify source still matches `file_sha256` and `unlinkSync` source).
   - Otherwise, publish non-destructively (picking `<stem>-2.<ext>` on hash-different collisions via `O_EXCL` / `linkSync`; across volumes on `EXDEV`, copy to temp preserving source `com.apple.quarantine` xattrs, `O_EXCL` publish, verify destination `file_sha256`, then for `move` re-verify and `unlinkSync` source). Record `'copied'`/`'moved'` and `resolved_path`.
3. **`deny`:** Set `status = 'denied'`; future files matching `file_sha256` remain suppressed silently.
