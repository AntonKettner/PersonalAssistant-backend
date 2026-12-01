# 01 — Contracts, `pa.sock` Transport, Provider Runners & Safety

## 1. Compiled Contracts (Single Source of Truth)

All Zod schemas, config/route validators, allowlists, lock helpers, path helpers, and SQLite DDL live in compiled TypeScript (`tsc -b packages/shared && bun test packages/shared`):
- **Schemas & Validators ([`packages/shared/src/schemas.ts`](../packages/shared/src/schemas.ts)):**
  - `ConfigSchema.parse()` (`validateConfig()`) & `RoutesFileSchema.parse()` (`validateRoutes()`) enforce all invariants in `.superRefine()`, including `AbsolutePathSchema` (no control chars, `.`, or `..`), unique `providers.chain`, distinct hotkeys, `getUntrustedProviders(cfg).length > 0`, `.git`/control-char-free relative subpaths, and unified alias / `DISPATCH_RESERVED_WORDS` uniqueness.
  - Route-scoped JSON-schema factories `meetingClassificationSchema()` / `downloadClassSchema()`, `sanitizeSynthesis()` / `toSingleLine()`, and the **8 compiled Response DTOs** (`HealthResponseSchema`, `RoutesResponseSchema`, `InboxResponseSchema`, `HistoryResponseSchema`, `MeetingDetailResponseSchema`, `MeetingsSyncResponseSchema`, `ProvidersResponseSchema`, `DoctorResponseSchema`).
- **SQLite State ([`packages/shared/src/sql.ts`](../packages/shared/src/sql.ts)):** Exports ordered `STATE_DB_OPEN_PRAGMAS` (`journal_mode = WAL`, `foreign_keys = ON`) and `MIGRATIONS` (8 resting-state tables with FK and generated `CHECK` constraints).
- **Lock, Env & Paths ([`packages/shared/src/lock.ts`](../packages/shared/src/lock.ts), [`env.ts`](../packages/shared/src/env.ts), [`paths.ts`](../packages/shared/src/paths.ts)):** `@pa/shared/lock` (`tryAcquireLock` via `bun:ffi` `flock`), `buildProviderEnv()`, pure lexical `loadValidated()`, `canonicalizePath()`, and `assertConfinedPath()`.

---

## 2. Runtime Ownership, `pa.sock` Transport & Secrets

- **Config dir (`PA_CONFIG_DIR` -> `$XDG_CONFIG_HOME/personal-assistant` -> `~/.config/personal-assistant`, `0700`):** `config.yaml` (`0600`), `routes.yaml` (`0600`), `secrets.enc` / `secrets.dev.enc` (`0600`).
- **State dir (`PA_STATE_DIR` -> `$XDG_STATE_HOME/personal-assistant` -> `~/.local/state/personal-assistant`, `0700`):** `backend.lock` (`0600`), `pa.sock` (`0600`), `state.db` (`0600`), `inbox/`, `backups/`, `logs/`.
- **Single-Writer Startup (`pa-backend`):**
  1. Checks socket path byte length `< 104` (macOS `sockaddr_un.sun_path` limit).
  2. Acquires non-blocking `tryAcquireLock(stateDir/backend.lock)` (`flock` via `@pa/shared/lock`), polling `100ms` up to `2000ms` during restarts. If still unacquired: when `PA_SUPERVISED=1`, exits a distinct non-zero code with stderr `{"error":"already_running","pid":<pid>}` (Electron surfaces the error without restart-looping or adopting an unreachable backend lacking stdin secrets); otherwise exits `0` iff `GET /api/health` on `pa.sock` succeeds, else non-zero.
  3. Once holding `backend.lock`, opens `state.db` running `STATE_DB_OPEN_PRAGMAS` (`WAL`, `foreign_keys = ON`) + `MIGRATIONS`, unlinks stale `pa.sock`, binds `Bun.serve({ unix: sockPath })` (`0600`), resolves `$SHELL` login `$PATH` once (sentinel-wrapped, `3s` timeout), loads settings via pure lexical `loadValidated()` (auto-seeding `personal` if `routes.yaml` absent), prints `{"socket":"<path>","pid":<pid>}` on stdout, and when `PA_SUPERVISED=1` exits within `1s` of `stdin` EOF, killing its child processes (in-flight work re-runs idempotently). Invalid config/routes at startup exits non-zero (no Electron restart loop).
- **Unified Settings Choke Point (`loadValidated`):** One async mutex serializes `PUT /api/config`, `PUT /api/routes` (`If-Match` `409`), `fs.watch` reloads of either file, and `new_project` validation. Every mutation validates both documents via pure `loadValidated()` before atomic `0600` temp-write + re-parse + `renameSync`. Invalid PUTs return `400` without writes; invalid `fs.watch` keeps the last-good pair and emits `hud.alert`. Whenever commit replaces the in-memory pair with a changed content hash (PUT or valid `fs.watch`), emit `config.updated` and/or `routes.updated { etag }` (no-op watch echoes emit nothing).
- `routes.yaml` stores explicit routes, including projects scaffolded by meeting triage. The meeting catalog also caches eligible active T3 projects for 60 seconds and refreshes when settings change. It keeps discovered routes in memory. `router.discovery.t3` defaults to `true`, and `router.discovery.exclude` accepts absolute path prefixes. An explicit route takes precedence at the same canonical path.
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
| `GET /api/routes` | — | `RoutesResponseSchema` *(live `pathStatus.confined` / `exists` / `rawGitSafe`)* | — |
| `PUT /api/routes` | `RoutesFileSchema` + `If-Match` | `RoutesResponseSchema` | `routes.updated` |
| `GET /api/secrets/status` | — | `SecretsStatusSchema` (`t3_webhook` requires URL + secret) | — |
| `POST /api/dictation/sessions` | `DictationStartSchema` | `{ sessionId, modeId, modeName }` | `dictation.state` |
| `POST /api/dictation/sessions/:id/audio` | Raw 16kHz PCM stream | `{ bytes }` | `dictation.tokens` |
| `POST /api/dictation/sessions/:id/stop` | — | `DictationResultSchema` | `dictation.completed`, `dictation.state` |
| `POST /api/dictation/sessions/:id/cancel` | — | `{ ok: true }` | `dictation.state` |
| `POST /api/dictation/test-text` | `DictationTestTextSchema` | `{ rawText, processedText, deliveredOutput }` | — |
| `GET /api/inbox` | — | `InboxResponseSchema` *(includes `triage` and `failedMeetings`)* | — |
| `GET /api/history` | `?q=&type=all\|dictation\|meeting&limit=50&offset=0` | `HistoryResponseSchema` | — |
| `GET /api/meetings/:noteId` | — | `MeetingDetailResponseSchema` (`noteMarkdown` capped `256 KB`, read under the filed `projectRoot`, `null` if missing/unconfined; `waiting` says why an `active` meeting isn't filed yet; `404` unknown id) | — |
| `GET /api/meetings/projects` | — | `MeetingsProjectsResponseSchema` | — |
| `POST /api/meetings/dry-run` | `MeetingsDryRunSchema` | `MeetingsDryRunResponseSchema` | — |
| `POST /api/meetings/sync` | `MeetingsSyncSchema` | `MeetingsSyncResponseSchema` | `inbox.updated`, `meeting.updated` |
| `POST /api/meetings/:noteId/retry` | — | `{ status }` | `inbox.updated`, `meeting.updated` |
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
| `anthropic` | `<cli_path> -p --model <model> --tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}' --output-format json --json-schema <schemaJson> --disable-slash-commands --no-session-persistence` *(never `--bare`)* `.is_error === true` -> `invalid_output`; else extract `.structured_output` or `.result` -> Zod parse |
| `codex` | `<cli_path> exec -m <model> -s read-only --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --output-schema <tmpSchemaFile> -o <tmpOutFile> -` | Read `<tmpOutFile>` -> Zod parse |

- **Allowlisted Env (`buildProviderEnv`):** Only `PROVIDER_ENV_ALLOWLIST` (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TERM`, proxy/CA vars, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `PA_STATE_DIR`, `XDG_STATE_HOME`), plus `PA_TALKBACK_SUPPRESS=1` when `suppressTalkback: true`.
- **Error Classification (never matching user/model prose):** Unparseable or missing CLI stdout/output-file envelopes classify as `unavailable`; a parsed CLI envelope whose payload fails the task Zod schema classifies as `invalid_output`:

| Kind | Provider Cooldown | Health Update (`provider_health` + SSE) | Counts as Item `attempts` |
| --- | --- | --- | --- |
| `quota` | `quota_cooldown_sec` (`900s`) | Yes (`cooldown_until` set) | No (item defers) |
| `unavailable` | `quota_cooldown_sec` (`900s`) | Yes (`cooldown_until` set) | Yes (per-item backoff) |
| `transient` | `cooldown_sec` (`60s`) | Yes (`cooldown_until` set) | Yes (per-item backoff) |
| `invalid_output` | None | Yes (`last_error_kind`, `consecutive_failures` only) | Yes (per-item attempt) |
| `deadlineMs` timeout | None | No | Yes (or pre-AI dictation fallback) |

---

## 5. Path & Git Safety Primitives (`packages/backend/src/core/safety.ts`)

1. **`resolveSafePath(candidate, routeRoot, allowedRoots)`:** Every PA content write, read (`GET /api/meetings/:noteId`), and backup passes through `assertConfinedPath` in [`packages/shared/src/paths.ts`](../packages/shared/src/paths.ts): checks full canonical chain `target -> routeRoot -> configured roots` (failing closed on dangling/escaping symlinks, `.git` segments case-insensitively, and without case folding) and writes via temp file + `O_NOFOLLOW`.
2. **`assertRawPathGitSafe(targetFilePath)` & `appendGitExclude(gitRoot, relDir)`:** Runs git with stripped `GIT_DIR`/`GIT_WORK_TREE`. Inside git, requires `git --literal-pathspecs ls-files --error-unmatch -- <relFile>` to exit `1` and `git check-ignore -q -- ./<relFile>` to exit `0`. The `./` prefix prevents a leading colon from introducing pathspec magic, since `check-ignore` rejects `--literal-pathspecs`. **`appendGitExclude()`** is the sole exception to the `.git` ban: it resolves `git -C <gitRoot> rev-parse --path-format=absolute --git-path info/exclude`, checks it against the literal `info/exclude` under the common Git directory to reject symlink redirection, and appends an anchored `/<relDir>/` rule once with `O_NOFOLLOW`.
3. **`backupFiles(paths, backupDir)`:** Copies target files before edits via `resolveSafePath` and prunes backups older than 30 days on startup.
