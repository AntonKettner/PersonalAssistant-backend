---
id: LLM-2
title: Provider runner can't find `claude` when the app starts pa-backend
status: in-progress (merged b99910ca; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P0
repo: PersonalAssistant
---
## Bug (found 2026-12-01 23:14)
Meeting 54 ("Habermas-Maschine Besprechung") stayed unsorted: classification failed in 3 ms with `unavailable`, anthropic went into a 15-min cooldown, and every meeting/background LLM task stalled.

Cause: the app spawns `pa-backend` with `PATH=/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin`; `claude` lives in `~/.local/bin`. `createProviderRunner` (`packages/backend/src/main.ts:138`) gets no `cliPaths`, so `providers.ts:183` spawns the bare `cli_path` ("claude") -> `Bun.spawn` ENOENT -> caught as `unavailable`. `main.ts:146-147` already has `userBins()` + `resolveCli` for t3/voice, but not for the provider runner.

Workaround in place: `~/.config/personal-assistant/config.yaml` sets `providers.definitions.anthropic.cli_path: /Users/antonkettner/.local/bin/claude` (backup in state `backups/`); cooldown cleared by hand and note 54 synced -> `habermas_machine`.

## Draft acceptance
- Provider CLIs resolve through the same `PATH + userBins()` lookup as t3 (at spawn time, so CLIs installed later work), for every provider.
- A CLI that isn't found is reported as its own error kind (e.g. `cli_missing`) with the name in `last_error_message`, not a generic `unavailable`, and shows in `pa health`.
- Regression test: runner with a PATH lacking the CLI's dir still finds it via userBins.
- After the fix, the config.yaml workaround can be removed.

## Fix (2026-12-01, merged b99910ca into `full-t3/pa-app-rework`, not pushed)
- `createProviderRunner` takes a `searchPath`; `main.ts` passes the login PATH plus `userBins()`, the same lookup t3/voice use. The CLI is resolved on every spawn, and the child gets that PATH (so `#!/usr/bin/env` interpreters in `~/.local/bin` also work).
- A CLI that isn't found records `cli_missing` with `"<name> not found on PATH"` in `last_error_message` and the short (`cooldown_sec`) cooldown. Migration 8 rebuilds `provider_health` so its CHECK accepts the new kind.
- `pa health` (`GET /api/health`) now lists provider health rows.
- Tests: missing CLI -> `cli_missing` with name; same runner finds the CLI and its env-shebang interpreter once they appear in the extra dir; migration 8 keeps existing rows. Typecheck clean, 198/198 tests; Sol review approved after 3 rounds.
- Open: verify in an installed build, then remove the `cli_path` workaround from `config.yaml` (user's call).
