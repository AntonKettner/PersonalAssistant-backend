# PersonalAssistant Build Context & Overnight Journal

Sanitized engineering log tracking specifications, Council reviews, architecture decisions, and implementation milestones.

## Status

- **Current Phase:** Phase 2 — Council Round 3 Review (Compiled Contract Schemas + Finalized v1.0 Specs)
- **Target Deliverable:** `PersonalAssistant v1.0` (`PersonalAssistant.app` + `dist/PersonalAssistant-1.0.0-arm64.dmg`), launching at user login by default once installed, verified and pushed to `origin/main`.

## Council Review Ledger

| Round | GPT Sol (`gpt-6.2-sol`) | Claude Opus (`claude-opus-5-5`) | Gemini 4 Neon (`gemini-pro-orchestrator-neon`) | Fable (`claude-fable-5-2`) | Outcome |
| --- | --- | --- | --- | --- | --- |
| R1 (`553205b`) | `5.5/10` | `6.6/10` | `7.2/10` | `~6/10` (shape) — genuine defects + root simplification needed | Applied root architecture fixes |
| R2 (`905152c`) | `7.1/10` | `7.8/10` | `8.3/10` | `~7.5/10` (converging) — compile schemas/DDL, unify invariants, resolve untrusted-input tool safety | Built `packages/shared` + hardened specs for R3 |

### Round 2 -> Round 3 Fixes Applied
1. **Compiled & Tested Single Source of Truth (`packages/shared`):** Replaced prose Zod/SQL blocks with compiled TypeScript (`schemas.ts`, `sql.ts`, `contracts.test.ts` verified with `tsc` + `bun test`), pinning Zod 4 `.prefault({})`, fixed `providers.definitions` without redundant `kind`, and resting-state-only DB constraints.
2. **Input-Trust Provider Policy (`untrusted_content`):** Renamed `private_content` -> `untrusted_content: ["anthropic"]` (enforcing tool-free `claude --tools ""` only), moved download classification into `untrusted_content` so untrusted PDFs/transcripts never invoke tool-capable `agy`/`codex`, kept `roles.default = [google, anthropic, codex]` for dictation cleanup, added `agy --print-timeout <sec>s`, `codex --ignore-user-config --ignore-rules --output-schema -o`, single env allowlist `buildProviderEnv`, 4 error classes (`quota`, `transient`, `unavailable`, `invalid_output`), and ensured caller deadlines never trigger cooldowns.
3. **Pure `pa.sock` + Main-Side Security Boundary:** Removed TCP fallback and `/internal/secrets/sync` (Main writes decrypted secrets over `pa-backend`'s stdin pipe); Main owns TCC permissions, Login Items, and `assertSender` IPC validation across `mainWindow`/`hudWindow`/`toastWindow` (`sandbox: true`, strict CSP, denied navigation/popups).
4. **Resting-State DB + Deterministic Synthesis & Triage:** Moved in-flight claims and TTL state (`computer-use` prompts, Stop-hook dedupe) strictly to memory; scoped OpenWhispr reads consistently + polled `openwhispr_folders` union; demoted `people`/`keywords` to Tier-2 hints; cut `todo_ops.update` so `add` uses replaceable `<!-- pa:note:<id> -->` blocks and `complete` flips only exact unique matches; appended missing raw dirs to `.git/info/exclude` on `Attach`.
5. **macOS Native Safety:** Input-scope-only CoreAudio `mic-in-use`, required `--expected-pid` check immediately before both `Cmd+V` and `Return`, `25 MB` extract-text cap + `3s` `SIGKILL`, `drain` ack before Soniox `""`, `Esc` shortcut active only while recording, and canonical REST/SSE table reconciliation.
