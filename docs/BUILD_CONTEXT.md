# PersonalAssistant Build Context & Overnight Journal

Sanitized engineering log tracking specifications, Council reviews, architecture decisions, and implementation milestones.

## Status

- **Current Phase:** Phase 3 — Implementation (spec council closed after R9; Gemini absent R7–R9 due to quota)
- **Target Deliverable:** `PersonalAssistant v1.0` (`PersonalAssistant.app` + `dist/PersonalAssistant-1.0.0-arm64.dmg`), launching at user login by default once installed, verified and pushed to `origin/main`.

## Slice 1

- Added the headless Bun backend for state, settings, provider execution, and OpenWhispr ingest. Triage applies attach, new project, and dismiss through a plain function.
- Git safety uses a `./`-prefixed path for `check-ignore` and rejects exclude-file symlink redirection. The macOS suite exercises the backend lock and signal shutdown with synthetic data.
- Astra review (Hold, 2 blockers / 6 majors) fixed by Opus: raw transcripts count as Git-safe only when their `.pa-*.tmp` siblings are ignored too; Attach refuses a deleted OpenWhispr note and staged copies survive until synthesis is `done`; todo/timeline/note writes fail with a conflict when the user edited the file mid-apply (existing file mode preserved); validated synthesis is saved to `kv_state` before the first write and replayed on crash re-runs; fenced Markdown is never edited; settings reload from disk (`fs.watch`, last-good kept) and route saves merge disk edits; unknown mic status defers synthesis; supervised stdin EOF exits within `1s`.
- Astra re-check fixes: exact temp path is checked against Git before any raw bytes are written; Attach/New Project check the note before scaffolding; replay is bound to the destination route and cleared atomically with `done`; unclosed code fences stop the apply (triage) instead of hiding PA lines; queued work re-checks `openwhispr.enabled` before every provider call; poll interval follows live config; OpenWhispr `busy_timeout` 500ms keeps the 1s supervised exit; helper reports unknown (not idle) when a process lookup fails. The PA-owned meeting note is regenerated on re-sync by design, so a mid-apply note edit retrying is expected.
- Added minimal `packages/native/macos-helper.swift` (`--version`, `mic-in-use`; `bun run build:helper` -> `packages/native/bin/`).
- Deferred to Slice 2: `pa.sock` bind + health handshake and stdin secrets frame; dated note filenames; OpenWhispr `participants` as Tier-2 routing hints.

## Slice 2a — Local API + CLI (track A5)

- `pa-backend` binds `0600` `pa.sock` after the lock (socket path `< 104` bytes, stale socket unlinked), prints the `{socket,pid}` handshake, reads newline-delimited `StdinSecretsFrameSchema` frames when supervised (`PA_TEST_MODE=1` env fallbacks), and an unsupervised second start exits `0` iff `GET /api/health` answers.
- Routes from 01 §3 that exist today; downloads, dictation, talkback and install-cli stay `404`. Settings PUTs run through the settings mutex; `config.updated` / `routes.updated` fire only on a changed content hash (routes etag = that hash).
- Voice dispatch per 05 §1 with an in-memory one-shot launch store (5 min) and `VoiceDispatchResponseSchema` (`route` = project id or `null`, `status` = `queued | launched | rejected`, rejections answer `200`). Terminal gets only `'<paBin>' voice launch <uuid>` via `osascript` argv.
- New `packages/cli` (`pa health | voice dispatch | voice launch | meetings sync | triage apply`), talking only over `pa.sock`.
- Astra review (8 findings) fixed: launch cwd is canonicalized and confined at dispatch and re-checked at consume; Terminal runs `'<pa>' voice launch --socket '<pa.sock>' <uuid>`; dispatch has a 4s hard deadline (osascript killed, entry dropped, `rejected`); `GET /api/routes` git probes are async and abort on shutdown; `pa.sock` is bound under umask `0177`; stdin frames are capped in bytes and dropped through their newline; settings PUTs validate against the on-disk sibling so a valid PUT repairs an invalid file; bodies over 1 MB get a logged `413 PAYLOAD_TOO_LARGE`.

## Phase A (OpenWhispr PA fork + PA API)

- Direction change (user, 2026-11-28): fork OpenWhispr as the single voice front-end (Soniox, no-speech meeting stop, Spokenly-style push-to-talk incl. a Command key that dispatches to PA); PA's own dictation HUD is dropped. Spec: `specs/07-openwhispr-fork.md`; plan: `docs/IMPLEMENTATION_PLAN.md`.
- Built by five parallel Opus agents in separate worktrees; reviewed by Astra in three rounds (fork: 2 blockers + 7 majors, then 5 majors, all fixed; PA API: 4 majors + 4 minors, then 3 majors, all fixed).
- Fork verification: full upstream suite green, unsigned arm64 DMG builds. Known follow-ups: upstream post-stop diarization may replace Soniox speaker labels; `no-speech` reason is logged but not stored on the note; other upstream saved-key providers still fall back to plaintext `.env` without secure storage; a stable local signing identity is needed so macOS permissions persist across rebuilds.

## Council Review Ledger

| Round | GPT Sol (`gpt-6.2-sol`) | Claude Opus (`claude-opus-5-5`) | Gemini 4 Neon (`gemini-pro-orchestrator-neon`) | Fable (`claude-fable-5-2`) | Outcome |
| --- | --- | --- | --- | --- | --- |
| R1 (`553205b`) | `5.5/10` | `6.6/10` | `7.2/10` | `~6/10` (shape) — genuine defects + root simplification needed | Applied root architecture fixes |
| R2 (`905152c`) | `7.1/10` | `7.8/10` | `8.3/10` | `~7.5/10` (converging) — compile schemas/DDL, unify invariants, resolve untrusted-input tool safety | Built `packages/shared` + hardened specs for R3 |
| R3 (`1bf7414`) | `8.0/10` | `8.4/10` | `9.0/10` | `8.3/10` (architecture approved; awaiting R4 root fixes) | Applied 12 root fixes & compiled contract hardening |
| R4 (`0d232b9`) | `8.5/10` | `8.9/10` | `9.5/10` | `8.8/10` (withheld pending R5 choke-point fixes) | Landed choke points & Response DTOs |
| R5 (`6735500`) | `8.3/10` | `8.0/10` | `8.8/10` | `8.4/10` (deletion-first R6 plan issued) | Replaced broken SQLite lock with `flock`, made `loadValidated` pure lexical, unified Downloads resolve & added `MeetingDetailResponseSchema` |
| R6 (`4fb2f48`) | `8.3/10` | `8.7/10` | lost (Antigravity quota outage) | plateaued-on-churn: 7 of 8 findings sit in R5→R6 rewrites | Replaced resolve procedure with 3 invariants, `queued` download attempts, bounded EOF exit |
| R7 (`28eedc5`, changed hunks only) | `7.0/10` | `8.6/10` | skipped (quota) | — | Restored per-route subdir check, `NULL` retry eligibility, UPDATE-not-INSERT, crash-resume via persisted `resolved_path`, removed same-hash target reuse, temp + exclusive `link()` publish, `/scan` resets `attempts` |
| R8 (`6a27dca`, changed hunks only) | `9.0/10` (1 major: `link()` fails on exFAT) | `9.0/10` (0 blockers, 0 majors) | skipped (quota) | — | `O_EXCL` reservation + rename (exFAT-safe), `F_FULLFSYNC` before unlink, dot-prefixed temp cleanup |
| R9 (`de99a56`, one sentence, Sol only) | `8.0/10` (1 major: rename not durable before unlink) | passed in R8 | skipped (quota) | — | Folder `F_FULLFSYNC` before unlink; spec phase closed — remaining durability/crash edges move to code review where they are testable |

### Round 5 -> Round 6 Deletion-First Fixes Applied
1. **Verified `flock` Single-Writer Lock (`@pa/shared/lock`) & `PA_SUPERVISED=1`:** Live Bun 1.3.14 testing showed SQLite file locking does not block a second Bun writer; replaced with `flock(fd, LOCK_EX | LOCK_NB)` on `stateDir/backend.lock` (verified in 3-case `lock.test.ts`: concurrent rejection, immediate `SIGKILL` release, zero fd inheritance across `sleep 30`), removed DB lock pragma from `STATE_DB_OPEN_PRAGMAS`, and added `PA_SUPERVISED=1` fail-closed handling so Electron never adopts a backend without its stdin secret pipe.
2. **Pure Lexical `loadValidated` + Write/Read-Time `assertConfinedPath`:** Moved live filesystem resolution out of `loadValidated()` (now pure lexical using `AbsolutePathSchema` rejecting control chars, `.`, and `..`) so unplugged drives/dangling symlinks never brick startup or config writes; live state goes to `pathStatus.confined` and `assertConfinedPath` enforces `target -> routeRoot -> allowedRoots` on reads/writes, with append-only `appendGitExclude()` as the sole narrow `.git/info/exclude` exception.
3. **One Idempotent Downloads Resolve Procedure & Fallback Uniformity:** Replaced conditional recovery branches with one 4-step observed-fact procedure (`resolved_path === NULL` -> verify target hash -> unlink only on `move` when `(dev, ino)` differ -> set `copied` iff hash-matching source remains); removed `.superRefine` from `DownloadClassSchema` so nulls/invalid subdirs fall back to route defaults; keyed classification error handling cleanly on cooldown vs item failure.
4. **History Markdown & Failed Meetings UI Contract:** Added `GET /api/meetings/:noteId` (`MeetingDetailResponseSchema` capped at `256 KB`), added `failedMeetings` to `InboxResponseSchema` (with `Retry` in Inbox & History and no Dismiss in v1.0), added `sanitizeSynthesis()` to drop empty normalized items, clarified `todo_completes` wording, classified unparseable CLI envelopes as `unavailable`, and emitted changed-hash SSE events from the settings commit point.

### Round 6 -> Round 7 Structural Fixes Applied (net-negative spec text)
1. **Resolve Invariants Replace Procedure:** never overwrite (exclusive first-free `-N`), never unlink the sole copy (`(dev, ino)` + hash), status records observed facts; dropped quarantine-state comparison on target reuse.
2. **Item Failures No Longer Poison Provider Cooldown:** downloads insert a `queued` row (`attempts`, `next_retry_at`) before classification; every error kind except `quota` counts an attempt; `is_error: true` -> `invalid_output`; dropped the `subdir` fallback clause the enum makes unreachable.
3. **Bounded Supervised Exit:** `pa-backend` exits within `1s` of `stdin` EOF; restart handover test restored.

**Deferred (test-plan / post-v1.0):** glob metacharacters in `raw_transcripts_dir` (trusted config), `deny` after a crashed publish leaving a target copy. **Dropped as out of scope (`00 §3` same-UID actor):** symlinked route root at voice launch, quarantine loss on byte-identical destination swap.

**Stop criterion (user, R7):** one round with no blocker and no in-scope major, tests green; then implement and review code.

**Reviewer brief rule from R7 on:** every finding must name an in-scope actor (per `00 §3`) and a user-visible consequence; otherwise it is a nit and does not move the score.

### App rework track "pa" (THR-1, THR-2, INS-1 server, ingest contract, MTG-4 render, REL-1 CLI)
- **Threads:** `threads/t3.ts` (argv-only `t3` wrapper, stdin text, Zod JSON, 2 concurrent, pre/post-submission errors), `threads/binding.ts` (exact `workspace_root` binding from the read-only T3 state DB), `threads/service.ts` (30 s index, categories, voice target). Dispatch picks `thread <query>` / `weiter|continue|noch was` / alias / pinned / new thread; post-submission failures return `unknown` without webhook replay.
- **Insights:** `usage/limits.ts` (Agent SDK `usage_EXPERIMENTAL_…({ skipBehaviors: true })` with a never-yielding prompt; `codex app-server` `account/rateLimits/read`; `agy -p /usage --output-format json`, which answers without a model turn, after an `agy --version` ≥ 1.1.11 check; one resolved path serves both launches), `usage/scan.ts` + `usage/history.ts` (numeric per-file/day/model aggregates keyed by path hash), `usage/pricing.ts` (daily LiteLLM cache). Both toggles live in `config.insights`, default off, enforced server-side (403). T3 Code ports carry `packages/backend/LICENSE-T3CODE.txt`.
- **Ingest:** `meeting_sessions` read via `sqlite_master`; every session must be `finalized`; `applied_rev` re-activates republished notes; app heartbeat replaces mic-in-use for its own bundle while fresh.
- **Process:** every child process gets `buildChildEnv`/`buildProviderEnv`; `pa-backend --version`, `pa --help`; deterministic startup errors exit 78.

- 2026-11-30: Chat wishes automation (backend slice 1): every T3 project gets `.chat-wishes/`; new user messages and final answers of completed threads are appended to `cache.md` without an LLM, and the synthesis provider folds a quiet cache into `wishes.md` at most every 30 min (history kept, shrinking rewrites rejected, concurrent edits win). Config `automations.chat_wishes` (on by default). Settings switch and setup question still open.

- Chat wishes view backend now exposes parsed wish lists, cache backlog and fold status through the local API. A shared per-root guard coordinates scheduled and manual folds. Provider cooldowns preserve the previous attempt time, and busy caches fold when the oldest entry reaches the configured interval.

- 2026-12-01: LLM-2 fixed. The provider runner resolves CLIs at spawn time through the same login PATH + user bin dirs as t3/voice and gives the child that PATH; a missing CLI records `cli_missing` ("<name> not found on PATH") with the short cooldown instead of `unavailable` + quota cooldown. Migration 8 rebuilds `provider_health` for the new kind; `pa health` lists provider health. Sol loop: 3 rounds, 5 findings fixed, approved.

- 2026-12-03: Wishes review info (THR-7 slice 2). A wish's `Change: app UI|backend|both` and `Council: <members> r1 a/b · r2 c/d (note)` / `Council: none` sub-bullets are parsed into `wish.review` and leave `detailMd`; the grammar is strict (rounds r1..rN in order, one 0–10 score with at most one decimal or `–` per member) and any other shape stays a detail. The merge prompt keeps the lines and writes them when an entry reports a change kind or council rounds. Council (Opus / Sol, Gemini skipped): r1 8/8 · r2 8.5/8.5 · r3 9/8.5 · r4 9.5/9 · r5 9.5/9.5.

- 2026-12-06: Wishes pipeline C0 (stop the bleeding). Scheduled chat-wishes merges retry with a gap that doubles per consecutive failure (never below the interval, capped at max(interval, 6 h)) and pause after 5 failures; manual merges still run and a success resets. A per-root request ticket replaces the manual/scheduled run flags so a requested merge is neither swallowed by a scheduled tick nor joined to an edit-discarded run. Council (Opus / Sol, Gemini skipped, quota): r1 9/8.5 · r2 9.3/9 · r3 9.5/8.5 · r4 9.5/9 · r5 9.5/8 · r6 9.5/8.5 · r7 9.5/8.5 · r8 –/9 · r9 9.5/9.5.
