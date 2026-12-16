# Providers, Threads, Voice, Usage & Testing Traps (`backend/`)

## Provider Runner & CLI Resolution (`packages/backend/src/core/providers.ts`)
- Resolves provider CLIs (defaults `agy`, `claude`, `codex`; each provider's `cli_path`) at **spawn time** using login shell `PATH` plus `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, and `<t3_base_dir>/bin` (wired in `packages/backend/src/main.ts`).
- Missing binaries record `cli_missing` using short `providers.cooldown_sec` (default `60`, surfaced in `GET /api/health`) instead of generic `unavailable` (`transient` uses it too); `quota` and `unavailable` use `providers.quota_cooldown_sec` (default `900`), `invalid_output` sets no cooldown.
- Provider invocations log token/duration telemetry to `provider_runs` (pruned by `scheduleProviderRunPruning`; read-only `previewComplete` for meeting dry-runs records nothing) and honor per-task timeouts; the daily cap is enforced by callers on scheduled work only (`watcher.ts`; `chatWishes.ts`, where manual folds skip it).

## T3 Threads & Voice Dispatch
- **T3 CLI wrapper (`packages/backend/src/threads/t3.ts`):** Argv-only `t3` execution, stdin text delivery, Zod JSON output, max 2 concurrent calls. With `PA_SANDBOX_ROOT` set (Free-Run) every T3 write (`send`, `start`, `project add`) throws `T3Error` kind `sandboxed` before spawning; thread routes answer 403 `SANDBOXED` and voice dispatch rejects everything but computer use (no webhook, no Terminal fallback). Reads keep working.
  - Distinguishes pre- vs post-submission errors (post-submission failure returns `unknown` without replay).
- **Binding (`packages/backend/src/threads/binding.ts`):** Read-only lookup of T3 projects from T3's SQLite state DB via exact `workspace_root` matching.
- **Thread service (`packages/backend/src/threads/service.ts`):** 30s refresh index, user categories, and pinned voice target.
- **Voice dispatch (`packages/backend/src/voice/dispatch.ts`):**
  - Routes spoken input: computer-use prefixes (`computer_use_prefixes`) / `thread <query>` / `weiter|continue|noch was` / alias / pinned target / new thread.
  - One-shot in-memory launch store (5-min TTL) with canonicalized, confined `cwd` (re-checked at consume); invokes Terminal only with `'<pa>' voice launch --socket '<pa.sock>' <uuid>` under a 4 s hard deadline (`DISPATCH_DEADLINE_MS`; launches falling back from an unavailable T3 thread service get 10 s, `THREAD_DISPATCH_DEADLINE_MS`).

## Usage, Limits & Insights (`packages/backend/src/usage/`)
- **Subscription limits (`packages/backend/src/usage/limits.ts`, `packages/backend/src/usage/limitsMappers.ts`):** Reads live rate limits from Claude Agent SDK, `codex app-server` (`account/rateLimits/read`), and `agy -p /usage --output-format json` (`agy --version` >= 1.1.11).
- **Agent usage history (`packages/backend/src/usage/scan.ts`, `packages/backend/src/usage/history.ts`):** Scans local CLI logs into numeric per-file/day/model aggregates keyed by path hash (no prompts/content stored).
- **Feature attribution & pricing (`packages/backend/src/usage/features.ts`, `packages/backend/src/usage/pricing.ts`):** Attributes `provider_runs` by task/feature and caches daily LiteLLM pricing tables.
- **Privacy gate:** Both `config.insights.subscription_usage` and `config.insights.agent_usage_history` default `false` and return `403` when off; turning them off clears cached data.

## Native Helper (`packages/native/macos-helper.swift`)
- Minimal arm64 Swift binary (`--version`, `mic-in-use`), compiled via `bun run build:helper`.
- Compiled standalone binaries (`bun run build:bins`) write to `dist/bin/pa-backend` and `dist/bin/pa` (never commit `dist/`).

## Testing & Runtime Traps (Empirical Friction Fixes)
- **Always set `TMPDIR=/tmp` for tests:** Run `TMPDIR=/tmp bun run test` (not bare `bun test`). macOS default `/var/folders/...` temp paths exceed the 104-byte Unix domain socket (`pa.sock`) limit and can hit sandbox write restrictions.
- **Never use `npm` or `yarn`:** Strictly `bun` (`bun run typecheck`, `TMPDIR=/tmp bun run test`, `bun run context:check`).
- **Fresh worktree setup:** Run `bun install --frozen-lockfile` inside a fresh `backend/` worktree so workspace `@pa/shared` links resolve cleanly (symlinking `node_modules` from the main checkout breaks `tsc -b` workspace resolution).
- **Isolated test env:** Tests use `PA_TEST_MODE=1` and `PA_TEST_OSASCRIPT` to mock stdin secrets and Terminal launch without touching `~/.config/personal-assistant/` or `~/.local/state/personal-assistant/`.
- **Test speed:** Git spawns dominate test time: every write into a Git repo runs several `git` checks in `packages/backend/src/core/safety.ts`. `scripts/test-preload.ts` (loaded via `bunfig.toml`) puts the real git binary ahead of macOS's `/usr/bin/git` xcrun shim (~10 ms per spawn). Harnesses take `git: true` only in tests that assert Git behavior (exclude, tracked, ignored); keep new tests on plain folders unless they check Git.
- **Property tests:** `fast-check` properties in `packages/backend/test/listText.property.test.ts` and `packages/backend/test/todoMarkdown.property.test.ts` hold the invariants behind past list, marker, parser and adoption fixes; add a fixed bug's case as an `examples` entry or a new property rather than a new example test. A failure prints the seed and a shrunk counterexample.
- **Targeted suites:**
  - Part suite while iterating: `TMPDIR=/tmp bun run test:fast` (~6 s; skips the spawn-heavy integration files listed in `package.json`).
  - `TMPDIR=/tmp bun test packages/backend/test/threads.test.ts packages/backend/test/voice.test.ts packages/backend/test/usage.test.ts`
  - Full verification: `bun run typecheck && TMPDIR=/tmp bun run test && bun run context:check` (files run in parallel, ~40 s).
