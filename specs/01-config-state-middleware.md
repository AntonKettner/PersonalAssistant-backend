# 01 — Contracts, `pa.sock` Transport, Provider Runners & Safety

## 1. Compiled Contracts (Single Source of Truth)

All Zod schemas, config/route validators, API/SSE DTOs, and SQLite DDL live directly in compiled TypeScript (verified by `tsc -b packages/shared && bun test packages/shared`):
- **Schemas & DTOs:** [`packages/shared/src/schemas.ts`](../packages/shared/src/schemas.ts)
  - `ConfigSchema` + `validateConfig()` boots cleanly from `{ version: 1 }` via Zod 4 `.prefault({})`.
  - `ProjectRouteSchema` + `validateRoutes()` boots cleanly from `{ id, root_path }` with default layout (`.meetings/`, `.meetings/raw/`, `.todos/README.md`, `.meetings/timeline.md`, `docs`). Missing default root dirs on disk do not fail route loading.
  - `validateConfig()` enforces `TOOL_FREE_PROVIDERS` (`["anthropic"]`) on `providers.roles.untrusted_content`.
- **SQLite State (`state.db`, WAL mode, 8 resting-state tables):** [`packages/shared/src/sql.ts`](../packages/shared/src/sql.ts)

---

## 2. Runtime Ownership, `pa.sock` Transport & Secrets

- **Config dir (`PA_CONFIG_DIR` -> `$XDG_CONFIG_HOME/personal-assistant` -> `~/.config/personal-assistant`, `0700`):** `config.yaml` (`0600`), `routes.yaml` (`0600`), `secrets.enc` / `secrets.dev.enc` (`0600`).
- **State dir (`PA_STATE_DIR` -> `$XDG_STATE_HOME/personal-assistant` -> `~/.local/state/personal-assistant`, `0700`):** `pa.sock` (`0600`), `backend.pid` (`0600`), `state.db` (`0600`), `inbox/`, `backups/`, `logs/`.
- **Single-Writer Startup (`pa-backend`):**
  1. Checks socket path byte length `< 104` (macOS `sockaddr_un.sun_path` limit).
  2. Reads `backend.pid`: if live process responds to `pa.sock` `/api/health`, exits cleanly to prevent dual backends; otherwise unlinks stale `pa.sock`.
  3. Resolves login shell `PATH` once (`$SHELL -ilc 'printf %s "$PATH"'`, `3s` timeout) so login-booted apps locate `agy`, `claude`, and `codex`.
  4. Binds `Bun.serve({ unix: sockPath })`, applies `chmodSync(sockPath, 0o600)`, runs `MIGRATIONS`, auto-seeds default `personal` route in `routes.yaml` if absent, prints `{"socket":"<path>","pid":<pid>}` on stdout, and listens for newline-delimited JSON secret frames on `stdin` (exiting cleanly on stdin EOF when supervised by Electron).
- **Secrets Handoff:** Electron Main decrypts `secrets.enc` via `safeStorage` (handling `!safeStorage.isEncryptionAvailable()` gracefully with a non-blocking banner) and writes `{ type: "secrets", secrets }` on `pa-backend`'s `stdin` pipe at boot and whenever updated. `SecretsSchema` holds `soniox_api_key`, `elevenlabs_api_key`, `t3_webhook_url`, and `t3_webhook_secret`. Standalone CLI/tests fall back to env vars only when `PA_TEST_MODE=1`.
- **Serialized `routes.yaml` Updates:** In-process async mutex wraps the full `read -> check If-Match ETag (409 on mismatch) -> modify -> validateRoutes -> atomic temp write (0600) + re-parse -> renameSync` cycle, plus `fs.watch` reload emitting `routes.updated`.

---

## 3. Canonical Backend API & SSE Surface (Over `pa.sock`)

Renderer never opens `pa.sock`; Electron Main proxies typed IPC requests and `MessagePort` PCM audio streams over `pa.sock`. Error responses follow `ApiErrorSchema` (`400 VALIDATION_ERROR`, `404 NOT_FOUND`, `409 CONFLICT`, `500 INTERNAL_ERROR`). Logs record `url.pathname`, status, and duration only.

| Method & Path | Request Schema / Query | Response | SSE Emitted |
| --- | --- | --- | --- |
| `GET /api/health` | — | `{ ok, version, pid, uptime_ms, onboarding_completed }` | — |
| `POST /api/onboarding/complete` | — | `{ ok: true }` | — |
| `GET /api/config` | — | `{ config }` | — |
| `PUT /api/config` | `ConfigSchema` | `{ config }` | `config.updated` |
| `GET /api/routes` | — | `{ routes, etag, path_status[] }` | — |
| `PUT /api/routes` | `RoutesFileSchema` + `If-Match` | `{ routes, etag, path_status[] }` | `routes.updated` |
| `GET /api/secrets/status` | — | `SecretsStatusSchema` | — |
| `POST /api/dictation/sessions` | `DictationStartSchema` | `{ sessionId, modeId, modeName }` | `dictation.state` |
| `POST /api/dictation/sessions/:id/audio` | Raw 16kHz PCM stream | `{ bytes }` | `dictation.tokens` |
| `POST /api/dictation/sessions/:id/stop` | — | `{ sessionId, rawText, processedText, deliveredOutput, partial }` | `dictation.completed`, `dictation.state` |
| `POST /api/dictation/sessions/:id/cancel` | — | `{ ok: true }` | `dictation.state` |
| `POST /api/dictation/test-text` | `DictationTestTextSchema` | `{ rawText, processedText, deliveredOutput }` | — |
| `GET /api/inbox` | — | `{ triage[], downloads[], talkbacks[] }` | — |
| `GET /api/history` | `?q=&type=all\|dictation\|meeting&limit=50&offset=0` | `{ dictations[], meetings[] }` | — |
| `POST /api/meetings/sync` | `MeetingsSyncSchema` | `{ scanned, processed[], triage[], skipped[] }` | `inbox.updated` |
| `POST /api/meetings/:noteId/retry` | — | `{ status }` | `inbox.updated` |
| `POST /api/triage/:id/apply` | `TriageApplySchema` | `{ status, route? }` | `inbox.updated`, `routes.updated` |
| `POST /api/downloads/scan` | — | `{ scanned, suggested }` | `inbox.updated` |
| `POST /api/downloads/:id/resolve` | `DownloadResolveSchema` | `{ status, resolvedPath? }` | `inbox.updated` |
| `POST /api/voice/dispatch` | `VoiceDispatchRequestSchema` | `{ route, status, message }` | `voice.hud_alert` |
| `POST /api/voice/computer-use/:id/consume` | — | `{ prompt, cwd }` | — |
| `POST /api/talkback/speak` | `TalkbackSpeakSchema` | `{ played, deferredId? }` | `inbox.updated` |
| `POST /api/talkback/hook` | `TalkbackHookSchema` | `204` or `{ queued }` | `inbox.updated` |
| `POST /api/talkback/:id/play` | — | `{ played, deferred }` | `inbox.updated` |
| `POST /api/talkback/:id/dismiss` | — | `{ ok: true }` | `inbox.updated` |
| `GET /api/providers` | — | `{ definitions, roles, health[] }` | — |
| `POST /api/providers/:id/reset` | — | `{ ok: true }` | `provider.health` |
| `POST /api/system/install-cli` | — | `{ symlinkPath }` | — |
| `GET /api/doctor` | `?live=0\|1` | `{ checks[] }` | — |
| `GET /api/logs/export` | — | Sanitized JSONL download | — |
| `GET /api/events` | — | `text/event-stream` (`SseEventSchema`) | All SSE events |

*(Live TCC permissions, Login Items, Dock visibility, and System Settings links are owned exclusively by Electron Main via `window.pa.system.*`, not backend HTTP.)*

---

## 4. Provider Runner Contract & Cooldown Failover

Every LLM call runs strictly as text-in, JSON-out inside an empty temp directory (`cwd`):
`complete<T>(role: ProviderRole, task: TaskKind, prompt: string, schema: z.ZodType<T>, deadlineMs: number): Promise<{ data: T, providerId: ProviderId, model: string }>`

| Provider ID | Exact Subprocess Invocation (prompt via `stdin`, empty temp `cwd`) | Output Extraction |
| --- | --- | --- |
| `google` | `<cli_path> -p --model <model> --output-format json --json-schema <tmpSchemaFile> --mode plan --sandbox --disable-slash-commands --print-timeout <sec>s` | JSON stdout (`response`/`result`) -> Zod parse |
| `anthropic` | `<cli_path> -p --model <model> --tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}' --output-format json --json-schema <schemaJson> --disable-slash-commands --no-session-persistence` *(never `--bare`)* | Reject if `.is_error === true`; extract `.structured_output` or `.result` -> Zod parse |
| `codex` | `<cli_path> exec -m <model> -s read-only --ephemeral --skip-git-repo-check --ignore-user-config --ignore-rules --output-schema <tmpSchemaFile> -o <tmpOutFile> -` | Read `<tmpOutFile>` -> Zod parse |

- **Allowlisted Subprocess Environment (`buildProviderEnv({ suppressTalkback })`):** Passes ONLY `PATH`, `HOME`, `USER`, `LOGNAME`, `SHELL`, `TMPDIR`, `LANG`, `LC_ALL`, `LC_CTYPE`, `TERM` (plus `PA_TALKBACK_SUPPRESS=1` when `suppressTalkback` is true). Strips all API keys, gateway tokens, cloud provider flags, and vault secrets.
- **Error Classification & Cooldowns:** Classify strictly on non-zero exit, stderr, or envelope error fields (`quota`, `transient`, `unavailable`, `invalid_output`) — never matching prose text. Caller `deadlineMs` aborts never trigger cooldowns. `quota` / `unavailable` sets `cooldown_until = now + quota_cooldown_sec`; `transient` / `invalid_output` sets `cooldown_until = now + cooldown_sec`. Updates `provider_health` and emits `provider.health`.

---

## 5. Path & Git Safety Primitives (`packages/backend/src/core/safety.ts`)

1. **`resolveSafePath(candidate, allowedRoots)`:** Expands `~`, NFC-normalizes, walks every existing component checking `lstatSync` (rejecting escaping or dangling symlinks), canonicalizes via `realpathSync`, verifies containment via `path.relative` (APFS case-folded on macOS), and writes files via temp file + `O_NOFOLLOW` verification.
2. **`assertRawPathGitSafe(targetFilePath)`:** Finds the nearest existing ancestor directory of `targetFilePath`, runs `git -C <ancestor> rev-parse --show-toplevel`:
   - If git reports `"not a git repository"`, returns `{ inGit: false, safe: true }`.
   - On any other git/permission error, aborts safely (`GitTrackingSafetyError`).
   - Inside a git repo: requires `git -C <gitRoot> ls-files --error-unmatch -- <rel>` to exit non-zero (not already tracked) **AND** `git -C <gitRoot> check-ignore -q -- <rel>` to exit `0`.
3. **`backupFiles(paths, backupDir)`:** Copies target files before edits and prunes backups older than 30 days on startup.
