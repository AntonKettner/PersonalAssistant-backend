# 04 — Downloads Triage & Floating Copy/Move/Deny

## 1. Watcher Lifecycle & Hash-Free Per-Dir Seeding

When `config.downloads.enabled === true`, `packages/backend/src/ingest/downloads/watcher.ts` watches `config.downloads.dir` (default `~/Downloads`) non-recursively:

1. **Per-Dir First-Run Seeding (`kv_state('downloads_seeded_dir:<sha256(dir)>')`):** When unset for the resolved watch directory, scan existing entries with `lstatSync` and insert regular files with `confidence = 0` and `status = 'preexisting'` using `(file_path, file_size, file_mtime_ms)` without hashing contents, then set `'1'`.
2. **Watch + Periodic Sweep:** `fs.watch(downloadsDir)` debounced per filename + periodic sweep every `reconcile_interval_sec` (`30s`).

---

## 2. Ignore Filter, Symlink Rejection, Settle & Dedupe

1. **Type & Ignore Rules (`lstatSync`):** Reject symlinks (`isSymbolicLink()`), directories, FIFOs, sockets, dotfiles, `.DS_Store`, 0-byte files, and `ignore_extensions` (`.crdownload`, `.part`, `.download`, `.tmp`, `.opdownload`, `.dmg`, `.pkg`, `.app`, `.iso`).
2. **Settle Check:** Re-stat after `settle_sec` (`2s`). Proceed only if still a regular file with `size > 0` and unchanged `(size, mtimeMs)`.
3. **Hash & Suppression:** Compute streaming `file_sha256`. Skip if `(file_path, file_size, file_mtime_ms)` already exists in `download_suggestions`, OR if any row has `file_sha256 = ? AND status = 'denied'`. Otherwise insert the row as `queued` (`confidence = 0`).

---

## 3. Bounded Signal Extraction (`packages/backend/src/ingest/downloads/extract.ts`)

1. **Metadata:** basename, lowercase extension, byte size.
2. **macOS `kMDItemWhereFroms`:** `mdls -raw -name kMDItemWhereFroms -- <absPath>` (`3s` timeout); treats `(null)` as empty; extracts normalized URL hostnames + path prefixes.
3. **Preview Extraction (`max_preview_chars = 2000`, `.pdf` + Plain Text Only in v1.0):**
   - Plain text/code (`.md`, `.txt`, `.csv`, `.tsv`, `.json`, `.yaml`, `.yml`, `.log`, `.ts`, `.py`): read first `8192` bytes, strip control chars, cap at `2000` chars.
   - **`.pdf` only:** pre-check `size <= 25 MB`; invoke `macos-helper extract-text <absPath> --max-chars 2000` (`3s` `SIGKILL` timeout). All other formats (including `.docx`/`.rtf`, binaries, oversized `.pdf`) classify from metadata + `WhereFroms` only.

---

## 4. Shared Classification & Noise Gate

1. **Deterministic Tier-1 Hit:** A unique Tier-1 `domains` or `tag` match via `core/router.ts` routes directly to `route.default_download_dir` with the original filename (`confidence = 1.0`, zero model call, `status = 'pending'`).
2. **LLM Classification (`complete("classification", ..., downloadClassSchema(routeIds, allowedSubdirs), 15_000)`):** Runs on `queued` rows whose `next_retry_at` is `NULL` or `<= now`, using `<untrusted_file_preview>` delimiters. `quota` leaves the row `queued`; every other [01 §4](./01-config-state-middleware.md) kind increments `attempts` (`60s`, `300s` backoff) up to `3`, then `failed` (manual `POST /api/downloads/scan` re-queues `failed` rows with `attempts = 0`).
3. **Confinement & Default Fallback:**
   - Validate `project_id` in `routes.yaml`. If `subdir` is `null` or not in that route's `[default_download_dir, ...download_subdirs]`, fall back to `route.default_download_dir`. If `suggested_filename` is `null`, fall back to original basename; sanitize via `path.basename` (no leading `.`) preserving original extension.
   - Confine destination via `resolveSafePath(..., route.root_path, allowedRoots)`; confinement failure sets `status = 'failed'` with reason.
   - If `project_id === null` or `confidence < config.downloads.min_confidence` (`0.75`), set `status = 'ignored'` (`>= 0.75` passes to `'pending'`).

---

## 5. Floating Toast Actions & Idempotent Resolve Procedure

Pending suggestions (`status = 'pending'`) emit `inbox.updated` -> Desktop App displays the **Floating Action Toast** (`Copy` default, `Move`, `Deny`) and lists the item in **Inbox**.

`POST /api/downloads/:id/resolve` (`DownloadResolveSchema: copy | move | deny`) takes an in-memory claim on a `pending` row and holds three invariants, re-checking observed files at each step so a crash anywhere re-runs safely:

1. **Never Overwrite:** A hash-matching persisted `resolved_path` counts as published. Otherwise `copy`/`move` verifies the source (`lstatSync`, no symlinks, matching `file_sha256`, else `failed`), confines the target via `resolveSafePath` (`409` keeping `pending`), reserves the first free `<stem>[-N].<ext>` with `O_CREAT | O_EXCL`, renames a completed, `F_FULLFSYNC`ed dot-prefixed temp file from the target folder over that reservation (preserving `com.apple.quarantine`; stray temps are removed on failure and at startup), `F_FULLFSYNC`s the target folder, and persists `resolved_path` before any unlink.
2. **Never Unlink the Sole Copy:** `move` unlinks the source only when it still matches `file_sha256` and a hash-matching `resolved_path` exists with a different `(dev, ino)`.
3. **Status Records Observed Facts:** `deny` -> `denied`; otherwise `copied` if a hash-matching source remains, else `moved`.
