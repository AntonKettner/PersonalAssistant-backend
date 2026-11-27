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
2. **LLM Classification (`complete("classification", ..., downloadClassSchema(routeIds, allowedSubdirs), 15_000)`):** Uses `<untrusted_file_preview>` delimiters (`DownloadClassSchema`, allowing `subdir: null` / `suggested_filename: null` when `project_id === null`). On `quota`/`unavailable` cooldown, skip without inserting a row so the next sweep retries; on terminal `invalid_output` or failure, record `status = 'failed'` without penalizing provider cooldown.
3. **Confinement & Noise Gate:**
   - Validate `project_id` in `routes.yaml` and confine `subdir` to `route.download_subdirs` or `route.default_download_dir` via `resolveSafePath(..., [route.root_path])` (forbidding `.git` segments and dangling symlinks).
   - Sanitize `suggested_filename` via `path.basename` (no leading `.`), preserving the original source extension.
   - If `project_id === null` or `confidence < config.downloads.min_confidence` (`0.75`), record `status = 'ignored'` (`>= 0.75` passes to `'pending'`).

---

## 5. Floating Toast Actions & Hash-Idempotent Publish

Pending suggestions (`status = 'pending'`) emit `inbox.updated` -> Desktop App displays the **Floating Action Toast** (`Copy` default, `Move`, `Deny`) and lists the item in **Inbox**.

`POST /api/downloads/:id/resolve` (`DownloadResolveSchema: copy | move | deny`):
1. **In-Memory Claim & `deny` Shortcut:** Acquire in-memory claim for suggestion ID and confirm SQLite status is `'pending'`. If **`action === "deny"`**, skip source filesystem re-verification and mark `status = 'denied'` immediately.
2. **Crash Recovery First (`copy` / `move`):** If `resolved_path` is already set and exists inside `resolveSafePath(..., [route.root_path])` with matching `file_sha256` (and carries `com.apple.quarantine` when a remaining source still carries it), finish idempotently: on `move`, `unlinkSync` any matching-hash source if still present, then set status `'copied'` / `'moved'`.
3. **Source Verification & Quarantine-Safe Publish:** Otherwise `lstatSync` source (reject symlinks) and verify `file_sha256` (mark `'failed'` on vanish/mismatch). Reuse an existing hash-identical target ONLY when its `com.apple.quarantine` state satisfies the source (if source carries quarantine and target lacks it, publish as `<stem>-2.<ext>` instead). Publish non-destructively preserving `com.apple.quarantine`, persist `resolved_path` while still `'pending'`, verify destination hash, `unlinkSync` source on `move` only after `resolved_path` is durable, then set final status `'copied'` / `'moved'`.
