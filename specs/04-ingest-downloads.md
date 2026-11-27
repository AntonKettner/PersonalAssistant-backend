# 04 — Downloads Triage & Floating Copy/Move/Deny

## 1. Watcher Lifecycle & Hash-Free Per-Dir Seeding

When `config.downloads.enabled === true`, `packages/backend/src/ingest/downloads/watcher.ts` watches `config.downloads.dir` (default `~/Downloads`) non-recursively:

1. **Per-Dir First-Run Seeding (`kv_state('downloads_seeded_dir:<sha256(dir)>')`):** When unset for the resolved watch directory, scan existing entries with `lstatSync` and insert regular files with `confidence = 0` and `status = 'preexisting'` using `(file_path, file_size, file_mtime_ms)` without hashing contents, then set `'1'`.
2. **Watch + Periodic Sweep:** `fs.watch(downloadsDir)` debounced per filename + periodic sweep every `reconcile_interval_sec` (`30s`).

---

## 2. Ignore Filter, Symlink Rejection, Settle & Dedupe

1. **Type & Ignore Rules (`lstatSync`):** Reject symlinks (`isSymbolicLink()`), directories, FIFOs, sockets, dotfiles, `.DS_Store`, 0-byte files, and `ignore_extensions` (`.crdownload`, `.part`, `.download`, `.tmp`, `.opdownload`, `.dmg`, `.pkg`, `.app`, `.iso`).
2. **Settle Check:** Re-stat after `settle_sec` (`2s`). Proceed only if still a regular file with `size > 0` and unchanged `(size, mtimeMs)`.
3. **Hash & Suppression:** Compute streaming `file_sha256`. Skip if `(file_path, file_size, file_mtime_ms)` already exists in `download_suggestions`, OR if any row has `file_sha256 = ? AND status = 'denied'`.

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
2. **LLM Classification (`complete("classification", ..., downloadClassSchema(routeIds, allowedSubdirs), 15_000)`):** Uses `<untrusted_file_preview>` delimiters. Keyed directly on [01 §4](./01-config-state-middleware.md)'s Cooldown column: error kinds with a cooldown (`quota`, `unavailable`, `transient`) insert **no row** so the next sweep retries; kinds without cooldown (`invalid_output`, deadline timeout) insert `status = 'failed'` (manual `POST /api/downloads/scan` re-queues `failed` rows).
3. **Confinement & Default Fallback:**
   - Validate `project_id` in `routes.yaml`. If `subdir` is `null` or not in `[route.default_download_dir, ...route.download_subdirs]`, fall back to `route.default_download_dir`. If `suggested_filename` is `null`, fall back to original basename; sanitize via `path.basename` (no leading `.`) preserving original extension.
   - Confine destination via `resolveSafePath(..., route.root_path, allowedRoots)`; confinement failure inserts `status = 'failed'` with reason.
   - If `project_id === null` or `confidence < config.downloads.min_confidence` (`0.75`), record `status = 'ignored'` (`>= 0.75` passes to `'pending'`).

---

## 5. Floating Toast Actions & Idempotent Resolve Procedure

Pending suggestions (`status = 'pending'`) emit `inbox.updated` -> Desktop App displays the **Floating Action Toast** (`Copy` default, `Move`, `Deny`) and lists the item in **Inbox**.

`POST /api/downloads/:id/resolve` (`DownloadResolveSchema: copy | move | deny`) acquires an in-memory claim, confirms SQLite `status === 'pending'`, and executes one idempotent 4-step procedure (zero DDL change):

1. **If `resolved_path` is `NULL`:** If `action === "deny"`, set `status = 'denied'` and stop. Otherwise verify `source` (`lstatSync`, no symlinks, matching `file_sha256` -> `failed` on vanish/mismatch), confine target via `resolveSafePath` (`409` keeping `pending` if unconfined), publish non-destructively (reusing an existing hash-matching target only when its `com.apple.quarantine` state satisfies source, else `<stem>-2.<ext>`; preserving `com.apple.quarantine`), and persist `resolved_path` while still `pending`.
2. **Verify Target Hash:** Check `resolved_path` exists with matching `file_sha256`; if missing, republish if source survives with matching hash, else mark `failed` and stop.
3. **Safe Unlink (`move` only):** Unlink source ONLY when `action === "move"`, source still matches `file_sha256`, AND `lstatSync(source)` and `lstatSync(resolved_path)` differ in `(dev, ino)` (prevents deleting the sole copy on dir overlap or APFS case mismatch).
4. **Observed Final Status:** Set `status = 'copied'` if a hash-matching source still exists at `file_path`, else `status = 'moved'`.
