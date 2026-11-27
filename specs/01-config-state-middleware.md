# 01 — Contracts, `pa.sock` Transport, Provider Runners & Safety

## 1. Compiled Contracts (Single Source of Truth)

All Zod schemas, config/route validators, allowlists, path helpers, and SQLite DDL live directly in compiled TypeScript (`tsc -b packages/shared && bun test packages/shared`):
- **Schemas & Validators ([`packages/shared/src/schemas.ts`](../packages/shared/src/schemas.ts)):**
  - `ConfigSchema.parse()` (`validateConfig()`) boots cleanly from `{ version: 1 }` and enforces all cross-field invariants inside `.superRefine()` (mode IDs, `default_mode_id`, enabled `providers.chain`, `getUntrustedProviders(cfg).length > 0`, `talkback.elevenlabs`, strict unknown-key rejection, YAML empty-section `null` handling).
  - `RoutesFileSchema.parse()` (`validateRoutes()`) enforces safe relative subpaths (`validateRelativeSubpath()`), unique `openwhispr_folders`, and unified alias uniqueness across `id`, `name`, `tags`, and `DISPATCH_RESERVED_WORDS`.
- **SQLite State ([`packages/shared/src/sql.ts`](../packages/shared/src/sql.ts)):** WAL mode, 8 resting-state tables with generated `CHECK` constraints, `triage_items` foreign key to `note_sync_state(note_id)`, and `deferred_talkbacks.raw_text` + nullable `spoken_text`.
- **Env & Paths ([`packages/shared/src/env.ts`](../packages/shared/src/env.ts), [`packages/shared/src/paths.ts`](../packages/shared/src/paths.ts)):** `buildProviderEnv()` allowlist and APFS-exact `canonicalizePath()` + `validateRoutesAgainstConfig()` (root containment across `privat`, `projects`, `extra` plus `voice.computer_use_prefixes` alias check).

---

## 2. Runtime Ownership, `pa.sock` Transport & Secrets

- **Config dir (`PA_CONFIG_DIR` -> `$XDG_CONFIG_HOME/personal-assistant` -> `~/.config/personal-assistant`, `0700`):** `config.yaml` (`0600`), `routes.yaml` (`0600`), `secrets.enc` / `secrets.dev.enc` (`0600`).
- **State dir (`PA_STATE_DIR` -> `$XDG_STATE_HOME/personal-assistant` -> `~/.local/state/personal-assistant`, `0700`):** `pa.sock` (`0600`), `state.db` (`0600`), `inbox/`, `backups/`, `logs/`. (No PID file.)
- **Single-Writer Startup (`pa-backend`):**
  1. Checks socket path byte length `< 104` (macOS `sockaddr_un.sun_path` limit).
  2. Opens `state.db` and acquires kernel-released **`PRAGMA locking_mode = EXCLUSIVE; BEGIN IMMEDIATE; COMMIT;`** **before** inspecting or unlinking `pa.sock`. If busy (`SQLITE_BUSY`): during Electron restart handover, retries briefly (up to `2000ms`) while any exiting sibling closes; if an unsupervised backend already answers `GET /api/health` on `pa.sock`, exits `0` without touching `pa.sock`.
  3. Once holding the exclusive DB lock, unlinks any stale `pa.sock`, binds `Bun.serve({ unix: sockPath })`, applies `chmodSync(sockPath, 0o600)`, runs `MIGRATIONS`, resolves login `$PATH` once (`$SHELL -ilc 'printf %s "$PATH"'`, `3s` timeout), auto-seeds `personal` route if absent, prints `{"socket":"<path>","pid":<pid>}` on stdout, and exits cleanly on `stdin` EOF when supervised by Electron.
- **Secrets Handoff:** Electron Main decrypts `secrets.enc` via `safeStorage` and writes `StdinSecretsFrameSchema` (`{ type: "secrets", secrets, vault_available }`) on `pa-backend`'s `stdin` pipe at boot and update. `SecretsSchema` enforces `https:` (or `http:` only on loopback) for `t3_webhook_url`. In `PA_TEST_MODE=1`, secrets fall back to `PA_TEST_SONIOX_API_KEY`, `PA_TEST_ELEVENLABS_API_KEY`, `PA_TEST_T3_WEBHOOK_URL`, and `PA_TEST_T3_WEBHOOK_SECRET`.
- **Serialized `routes.yaml` Updates:** In-process async mutex wraps `read -> check If-Match ETag (409) -> modify -> validateRoutes & validateRoutesAgainstConfig -> atomic 0600 temp write + re-parse -> renameSync`, plus `fs.watch` reload emitting `routes.updated`.

---

## 3. Canonical Backend API & SSE Surface (Over `pa.sock`)

Renderer never opens `pa.sock`; Electron Main proxies typed IPC requests and `MessagePort` PCM audio streams over `pa.sock`. Error responses use `ApiErrorSchema` (`400 VALIDATION_ERROR`, `404 NOT_FOUND`, `409 CONFLICT`, `500 INTERNAL_ERROR`). Logs record `url.pathname`, status, and duration only.

| Method & Path | Request Schema / Query | Response | SSE Emitted |
| --- | --- | --- | --- |
| `GET /api/health` | — | `{ ok, version, pid, uptime_ms, onboarding_completed }` | — |
| `POST /api/onboarding/complete` | — | `{ ok: true }` *(sets `kv_state('onboarding_completed') = '1'`)* | — |
| `GET /api/config` | — | `{ config }` | — |
| `PUT /api/config` | `ConfigSchema` | `{ config }` | `config.updated` |
| `GET /api/routes` | — | `{ routes, etag, path_status[] }` | — |
| `PUT /api/routes` | `RoutesFileSchema` + `If-Match` | `{ routes, etag, path_status[] }` | `routes.updated` |
| `GET /api/secrets/status` | — | `SecretsStatusSchema` (`t3_webhook` requires URL + secret) | — |
| `POST /api/dictation/sessions` | `DictationStartSchema` | `{ sessionId, modeId, modeName }` | `dictation.state` |
| `POST /api/dictation/sessions/:id/audio` | Raw 16kHz PCM stream | `{ bytes }` | `dictation.tokens` |
| `POST /api/dictation/sessions/:id/stop` | — | `DictationResultSchema` | `dictation.completed`, `dictation.state` |
| `POST /api/dictation/sessions/:id/cancel` | — | `{ ok: true }` | `dictation.state` |
| `POST /api/dictation/test-text` | `DictationTestTextSchema` | `{ rawText, processedText, deliveredOutput }` | — |
| `GET /api/inbox` | — | `{ triage[], downloads[], talkbacks[] }` | — |
| `GET /api/history` | `?q=&type=all\|dictation\|meeting&limit=50&offset=0` | `{ dictations[], meetings[] }` | — |
| `POST /api/meetings/sync` | `MeetingsSyncSchema` | `{ scanned, processed[], triage[], skipped[] }` | `inbox.updated` |
| `POST /api/meetings/:noteId/retry` | — | `{ status }` | `inbox.updated` |
| `POST /api/triage/:id/apply` | `TriageApplySchema` | `{ status, route? }` | `inbox.updated`, `routes.updated` |
| `POST /api/downloads/scan` | — | `{ scanned, suggested }` | `inbox.updated` |
| `POST /api/downloads/:id/resolve` | `DownloadResolveSchema` | `{ status, resolvedPath? }` | `inbox.updated` |
| `POST /api/voice/dispatch` | `VoiceDispatchRequestSchema` | `{ route, status, message }` | `hud.alert` |
| `POST /api/voice/launch/:id/consume` | — | `VoiceLaunchConsumeResponseSchema` (`{ argv, cwd }`) | — |
| `POST /api/talkback/speak` | `TalkbackSpeakSchema` | `{ played, deferredId? }` | `inbox.updated` |
| `POST /api/talkback/hook` | `TalkbackHookSchema` | `204` or `{ queued }` | `inbox.updated` |
| `POST /api/talkback/:id/play` | — | `{ played: true }` (or `409` while dictating) | `inbox.updated` |
| `POST /api/talkback/:id/dismiss` | — | `{ ok: true }` | `inbox.updated` |
| `GET /api/providers` | — | `{ definitions, chain, untrusted, health[] }` | — |
| `POST /api/providers/:id/reset` | — | `{ ok: true }` | `provider.health` |
| `POST /api/system/install-cli` | — | `{ symlinkPath, hookInstalled }` | — |
| `GET /api/doctor` | — | `{ checks[] }` *(offline checks)* | — |
| `POST /api/doctor/live` | — | `{ checks[] }` *(live Soniox & enabled CLIs)* | — |
| `GET /api/logs/export` | — | Sanitized JSONL download | — |
| `GET /api/events` | — | `text/event-stream` (`SseEventSchema`) | All SSE events |

*(Live TCC permissions, Login Items, Dock visibility, and System Settings links are owned by Electron Main via `window.pa.system.*`, not backend HTTP.)*

---

## 4. Provider Runner Contract & Cooldown Failover

Every LLM call runs strictly as text-in, JSON-out inside an empty temp directory (`cwd`), running **at most one attempt** per `complete()` call within total `deadlineMs` (failover occurs across calls via persisted SQLite cooldowns):
`complete<T>(task: TaskKind, prompt: string, schema: z.ZodType<T>, deadlineMs: number): Promise<{ data: T, providerId: ProviderId, model: string }>`
- `"dictation_cleanup"` selects first non-cooling enabled provider from `config.providers.chain`.
- `"classification" | "synthesis" | "speech_distill"` selects strictly from `getUntrustedProviders(config)` (`TOOL_FREE_PROVIDERS`).

| Provider ID | Exact Subprocess Invocation (prompt via `stdin`, empty temp `cwd`) | Output Extraction |
| --- | --- | --- |
| `google` | `<cli_path> -p --model <model> --output-format json --json-schema <tmpSchemaFile> --mode plan --sandbox --disable-slash-commands --print-timeout <sec>s` | JSON stdout (`response`/`result`) -> Zod parse |
| `anthropic` | `<cli_path> -p --model <model> --tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}' --output-format json --json-schema <schemaJson> --disable-slash-commands --no-session-persistence` *(never `--bare`)* | Reject if `.is_error === true`; extract `.structured_output` or `.result` -> Zod parse |
| `codex` | `<cli_path> exec -m <model> -s read-only --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --output-schema <tmpSchemaFile> -o <tmpOutFile> -` | Read `<tmpOutFile>` -> Zod parse |

- **Allowlisted Subprocess Env (`buildProviderEnv`):** Only `PROVIDER_ENV_ALLOWLIST` (`PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TERM`, proxy/CA vars `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`/`SSL_CERT_FILE`/`NODE_EXTRA_CA_CERTS`, and `CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`PA_STATE_DIR`/`XDG_STATE_HOME`), plus `PA_TALKBACK_SUPPRESS=1` when `suppressTalkback: true`.
- **Error Classification & Cooldowns:** Classify strictly on non-zero exit, stderr, or envelope fields (`quota`, `transient`, `unavailable`, `invalid_output`) — never matching user/model prose. Caller `deadlineMs` timeouts never set cooldowns. `quota`/`unavailable` sets `cooldown_until = now + quota_cooldown_sec`; `transient`/`invalid_output` sets `cooldown_until = now + cooldown_sec`. Updates `provider_health` and emits `provider.health`.

---

## 5. Path & Git Safety Primitives (`packages/backend/src/core/safety.ts`)

1. **`resolveSafePath(candidate, allowedRoots)`:** Uses [`packages/shared/src/paths.ts`](../packages/shared/src/paths.ts) (`canonicalizePath` via `fs.realpathSync.native` on each root and target's nearest existing ancestor + exact path prefix match, no case folding), walks every existing component checking `lstatSync` to reject escaping/dangling symlinks, and writes files via temp file + `O_NOFOLLOW` check.
2. **`assertRawPathGitSafe(targetFilePath)`:** Resolves git top-level via `git -C <ancestor> rev-parse --show-toplevel` (`{ inGit: false, safe: true }` outside git; `GitTrackingSafetyError` on unexpected git errors). Inside a git repo, requires `git -C <gitRoot> ls-files --error-unmatch -- <rel>` non-zero AND `git -C <gitRoot> check-ignore -q -- <rel>` == `0`. When excluding a subdir, always resolve `git -C <gitRoot> rev-parse --path-format=absolute --git-path info/exclude` so linked worktrees and monorepo subpaths work identically.
3. **`backupFiles(paths, backupDir)`:** Copies target files before edits and prunes backups older than 30 days on startup.
