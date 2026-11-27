# 01 — Contracts, `pa.sock` Transport, Provider Runners & Safety

## 1. Compiled Contracts (Single Source of Truth)

All Zod schemas, config/route validators, allowlists, path helpers, and SQLite DDL live in compiled TypeScript (`tsc -b packages/shared && bun test packages/shared`):
- **Schemas & Validators ([`packages/shared/src/schemas.ts`](../packages/shared/src/schemas.ts)):**
  - `ConfigSchema.parse()` (`validateConfig()`) & `RoutesFileSchema.parse()` (`validateRoutes()`) enforce all invariants in `.superRefine()`, including `AbsolutePathSchema`, unique `providers.chain`, distinct hotkeys, `getUntrustedProviders(cfg).length > 0`, `.git`-free relative subpaths, and unified alias / `DISPATCH_RESERVED_WORDS` uniqueness.
  - Route-scoped JSON-schema factories `meetingClassificationSchema()` / `downloadClassSchema()`, `toSingleLine()` sanitization, and the 7 compiled Response DTOs (`HealthResponseSchema`, `RoutesResponseSchema`, `InboxResponseSchema`, `HistoryResponseSchema`, `MeetingsSyncResponseSchema`, `ProvidersResponseSchema`, `DoctorResponseSchema`).
- **SQLite State ([`packages/shared/src/sql.ts`](../packages/shared/src/sql.ts)):** Exports ordered `STATE_DB_OPEN_PRAGMAS` (`locking_mode = EXCLUSIVE`, `journal_mode = WAL`, `foreign_keys = ON`) and `MIGRATIONS` (8 resting-state tables with FK and generated `CHECK` constraints).
- **Env & Paths ([`packages/shared/src/env.ts`](../packages/shared/src/env.ts), [`packages/shared/src/paths.ts`](../packages/shared/src/paths.ts)):** `buildProviderEnv()`, dangling-safe APFS `canonicalizePath()`, `hasGitPathSegment()`, `validateRoutesAgainstConfig()`, and `loadValidated()`.

---

## 2. Runtime Ownership, `pa.sock` Transport & Secrets

- **Config dir (`PA_CONFIG_DIR` -> `$XDG_CONFIG_HOME/personal-assistant` -> `~/.config/personal-assistant`, `0700`):** `config.yaml` (`0600`), `routes.yaml` (`0600`), `secrets.enc` / `secrets.dev.enc` (`0600`).
- **State dir (`PA_STATE_DIR` -> `$XDG_STATE_HOME/personal-assistant` -> `~/.local/state/personal-assistant`, `0700`):** `pa.sock` (`0600`), `state.db` (`0600`), `inbox/`, `backups/`, `logs/`.
- **Single-Writer Startup (`pa-backend`):**
  1. Checks socket path byte length `< 104` (macOS `sockaddr_un.sun_path` limit).
  2. Opens `state.db`, runs `STATE_DB_OPEN_PRAGMAS` (`EXCLUSIVE`, `WAL`, `foreign_keys = ON`), and executes `BEGIN IMMEDIATE; COMMIT;` **before** inspecting or unlinking `pa.sock`. If busy (`SQLITE_BUSY`): retries briefly (up to `2000ms`) during Electron restart handover; if an unsupervised sibling already serves `GET /api/health`, exits `0` without touching `pa.sock`.
  3. Unlinks stale `pa.sock`, binds `Bun.serve({ unix: sockPath })` (`0600`), runs `MIGRATIONS`, resolves `$SHELL` login `$PATH` once (sentinel-wrapped, `3s` timeout), loads settings via `loadValidated()` (seeding `personal` if `routes.yaml` absent), prints `{"socket":"<path>","pid":<pid>}` on stdout, and exits cleanly on `stdin` EOF when supervised. Invalid config/routes at startup exits non-zero (Electron surfaces the error without restart-looping).
- **Unified Settings Write & Watch Choke Point (`loadValidated`):** One async mutex serializes `PUT /api/config`, `PUT /api/routes` (`If-Match` `409`), `fs.watch` reloads of either file, and `new_project` candidate checks. Every write validates both files with `loadValidated()` before atomic `0600` temp-write + re-parse + `renameSync`. Invalid PUTs return `400` with nothing written; invalid `fs.watch` edits retain the last-good pair in memory and emit `hud.alert`.
- **Secrets Handoff:** Electron Main writes `StdinSecretsFrameSchema` (`{ type: "secrets", secrets, vault_available }`) on `pa-backend` `stdin` at boot/update (`t3_webhook_url` requires `https:` or loopback `http:`). In `PA_TEST_MODE=1`, secrets fall back to `PA_TEST_SONIOX_API_KEY`, `PA_TEST_ELEVENLABS_API_KEY`, `PA_TEST_T3_WEBHOOK_URL`, and `PA_TEST_T3_WEBHOOK_SECRET`.

---

## 3. Canonical Backend API & SSE Surface (Over `pa.sock`)

Renderer never opens `pa.sock`; Electron Main proxies typed IPC requests and `MessagePort` PCM audio streams over `pa.sock`. Errors use `ApiErrorSchema`. Logs record `url.pathname`, status, and duration only.

| Method & Path | Request Schema / Query | Response | SSE Emitted |
| --- | --- | --- | --- |
| `GET /api/health` | — | `HealthResponseSchema` | — |
| `POST /api/onboarding/complete` | — | `{ ok: true }` *(sets `kv_state('onboarding_completed') = '1'`)* | — |
| `GET /api/config` | — | `{ config }` | — |
| `PUT /api/config` | `ConfigSchema` | `{ config }` | `config.updated` |
| `GET /api/routes` | — | `RoutesResponseSchema` | — |
| `PUT /api/routes` | `RoutesFileSchema` + `If-Match` | `RoutesResponseSchema` | `routes.updated` |
| `GET /api/secrets/status` | — | `SecretsStatusSchema` (`t3_webhook` requires URL + secret) | — |
| `POST /api/dictation/sessions` | `DictationStartSchema` | `{ sessionId, modeId, modeName }` | `dictation.state` |
| `POST /api/dictation/sessions/:id/audio` | Raw 16kHz PCM stream | `{ bytes }` | `dictation.tokens` |
| `POST /api/dictation/sessions/:id/stop` | — | `DictationResultSchema` | `dictation.completed`, `dictation.state` |
| `POST /api/dictation/sessions/:id/cancel` | — | `{ ok: true }` | `dictation.state` |
| `POST /api/dictation/test-text` | `DictationTestTextSchema` | `{ rawText, processedText, deliveredOutput }` | — |
| `GET /api/inbox` | — | `InboxResponseSchema` | — |
| `GET /api/history` | `?q=&type=all\|dictation\|meeting&limit=50&offset=0` | `HistoryResponseSchema` | — |
| `POST /api/meetings/sync` | `MeetingsSyncSchema` | `MeetingsSyncResponseSchema` | `inbox.updated` |
| `POST /api/meetings/:noteId/retry` | — | `{ status }` | `inbox.updated` |
| `POST /api/triage/:id/apply` | `TriageApplySchema` | `{ status, route? }` | `inbox.updated`, `routes.updated` |
| `POST /api/downloads/scan` | — | `{ scanned, suggested }` | `inbox.updated` |
| `POST /api/downloads/:id/resolve` | `DownloadResolveSchema` | `{ status, resolvedPath? }` | `inbox.updated` |
| `POST /api/voice/dispatch` | `VoiceDispatchRequestSchema` | `{ route, status, message }` | `hud.alert` |
| `POST /api/voice/launch/:id/consume` | — | `VoiceLaunchConsumeResponseSchema` | — |
| `POST /api/talkback/speak` | `TalkbackSpeakSchema` | `{ played, deferredId? }` | `inbox.updated` |
| `POST /api/talkback/hook` | `TalkbackHookSchema` | `204` or `{ queued }` | `inbox.updated` |
| `POST /api/talkback/:id/play` | — | `{ played: true }` (`409` while dictating) | `inbox.updated` |
| `POST /api/talkback/:id/dismiss` | — | `{ ok: true }` | `inbox.updated` |
| `GET /api/providers` | — | `ProvidersResponseSchema` | — |
| `POST /api/providers/:id/reset` | — | `{ ok: true }` | `provider.health` |
| `POST /api/system/install-cli` | — | `{ symlinkPath, hookInstalled }` | — |
| `GET /api/doctor` | — | `DoctorResponseSchema` *(offline checks)* | — |
| `POST /api/doctor/live` | — | `DoctorResponseSchema` *(live Soniox & enabled CLIs)* | — |
| `GET /api/logs/export` | — | Sanitized JSONL download | — |
| `GET /api/events` | — | `text/event-stream` (`SseEventSchema`) | All SSE events |

*(Live TCC permissions, Login Items, Dock visibility, and System Settings links are owned by Electron Main via `window.pa.system.*`, not backend HTTP.)*

---

## 4. Provider Runner Contract & Error-Kind Table

Every LLM call runs text-in, JSON-out inside an empty temp directory (`cwd`), running **one attempt** per `complete()` call within `deadlineMs`:
`complete<T>(task: TaskKind, prompt: string, schema: z.ZodType<T>, deadlineMs: number): Promise<{ data: T, providerId: ProviderId, model: string }>`
(`"dictation_cleanup"` -> first non-cooling enabled provider in `providers.chain`; all other tasks -> `getUntrustedProviders(config)`).

| Provider ID | Exact Subprocess Invocation (prompt via `stdin`, empty temp `cwd`) | Output Extraction |
| --- | --- | --- |
| `google` | `<cli_path> -p --model <model> --output-format json --json-schema <tmpSchemaFile> --mode plan --sandbox --disable-slash-commands --print-timeout <sec>s` | JSON stdout (`response`/`result`) -> Zod parse |
| `anthropic` | `<cli_path> -p --model <model> --tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}' --output-format json --json-schema <schemaJson> --disable-slash-commands --no-session-persistence` *(never `--bare`)* | Reject if `.is_error === true`; extract `.structured_output` or `.result` -> Zod parse |
| `codex` | `<cli_path> exec -m <model> -s read-only --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --output-schema <tmpSchemaFile> -o <tmpOutFile> -` | Read `<tmpOutFile>` -> Zod parse |

- **Allowlisted Env (`buildProviderEnv`):** Only `PROVIDER_ENV_ALLOWLIST` (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TERM`, proxy/CA vars, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PA_STATE_DIR`, `XDG_STATE_HOME`), plus `PA_TALKBACK_SUPPRESS=1` when `suppressTalkback: true`.
- **Error Classification (strictly non-zero exit / stderr / envelope fields, never prose):**

| Kind | Provider Cooldown | Health Update (`provider_health` + SSE) | Counts as Item `attempts` |
| --- | --- | --- | --- |
| `quota` | `quota_cooldown_sec` (`900s`) | Yes (`cooldown_until` set) | No (item defers) |
| `unavailable` | `quota_cooldown_sec` (`900s`) | Yes (`cooldown_until` set) | No (item defers) |
| `transient` | `cooldown_sec` (`60s`) | Yes (`cooldown_until` set) | Yes (per-item backoff) |
| `invalid_output` | None | Yes (`last_error_kind`, `consecutive_failures` only) | Yes (per-item attempt) |
| `deadlineMs` timeout | None | No | Yes (or pre-AI dictation fallback) |

---

## 5. Path & Git Safety Primitives (`packages/backend/src/core/safety.ts`)

1. **`resolveSafePath(candidate, allowedRoots)`:** **Every PA write and backup path** passes through `resolveSafePath`. Uses [`packages/shared/src/paths.ts`](../packages/shared/src/paths.ts) (`canonicalizePath` failing closed on dangling symlinks, exact ancestor prefix comparison without case folding), walks existing components via `lstatSync` rejecting escaping/dangling symlinks, rejects any raw or canonicalized `.git` path segment case-insensitively (`hasGitPathSegment`), and writes via temp file + `O_NOFOLLOW`.
2. **`assertRawPathGitSafe(targetFilePath)`:** Runs git with `--literal-pathspecs` and stripped `GIT_DIR`/`GIT_WORK_TREE`: inside git, requires `ls-files --error-unmatch` non-zero AND `check-ignore -q` == `0`; resolves exclude file via `git rev-parse --path-format=absolute --git-path info/exclude`.
3. **`backupFiles(paths, backupDir)`:** Copies target files before edits via `resolveSafePath` and prunes backups older than 30 days on startup.
