# PersonalAssistant Build Context & Overnight Journal

Sanitized engineering log tracking specifications, Council reviews, architecture decisions, and implementation milestones.

## Status

- **Current Phase:** Phase 2 — Council Round 2 Review (v1.0 Hardened Specs)
- **Target Deliverable:** `PersonalAssistant v1.0` (`PersonalAssistant.app` + `dist/PersonalAssistant-1.0.0-arm64.dmg`), launching at user login by default once installed, verified and pushed to `origin/main`.

## Council Review Ledger

| Round | GPT Sol (`gpt-6.2-sol`) | Claude Opus (`claude-opus-5-5`) | Gemini 4 Neon (`gemini-pro-orchestrator-neon`) | Fable (`claude-fable-5-2`) | Outcome |
| --- | --- | --- | --- | --- | --- |
| R1 (`553205b`) | `5.5/10` | `6.6/10` | `7.2/10` | `~6/10` (shape) — genuine defects + root architectural simplification needed | Rewrote specs for Round 2 |

### Round 1 -> Round 2 Root Fixes Applied
1. **Verified External Contracts:** Probed and recorded exact contracts in `specs/00-overview.md` (Soniox empty **text** frame `""` + `<end>`/`<fin>` filtering; `agy` 1.5.15 with `gemini-4-hydrogen-medium` instead of retired `gemini` CLI; `claude` 2.1.332 `--tools "" --strict-mcp-config --setting-sources "" --settings '{"disableAllHooks":true}' --json-schema` without `--bare`; `codex exec -s read-only --ephemeral --output-schema --json`; Bun Unix socket HTTP/SSE/streaming POST; `bun build --compile` + individual `codesign`; OpenWhispr `folders` `(space_id, account_id, name)` uniqueness).
2. **Text-In, JSON-Out Only (`complete(role, prompt, schema)`):** Eliminated LLM write tools across all roles (`--tools ""` on Claude, `--sandbox --mode plan` on `agy`, `-s read-only` on Codex, empty temp cwd, stdin prompt, all API-key/gateway env vars stripped). Bun alone performs validated, backed-up, conflict-checked writes and builds the audit table from the actual applied diff.
3. **Explicit Threat Model + `0700` Unix Domain Socket (`pa.sock`):** Electron Main owns the `pa.sock` client and Keychain `safeStorage` vault, exposing typed preload IPC + bounded `MessagePort` for PCM to the `app://` renderer. Eliminates TCP port discovery, `?token=`, CORS, Host checks, and token-in-`runtime.json`.
4. **Single-Writer Architecture & Simple Cooldown Failover:** `pa` CLI is a thin client over `pa.sock`. Dropped `run_locks`, PID leases, SQLite audio lock, half-open circuit breaker races, and `failover_events`. Per-role chains: `roles.default = [google, anthropic, codex]` (Opus 5.5 first on Google exhaustion) and `roles.private_content = [anthropic, codex]` (keeps sensitive transcripts off unverified-retention providers by default).
5. **macOS Realities & Scope Cuts:** Native Swift `macos-helper` handles Maccy-safe focus-checked paste (`IsSecureEventInputEnabled` + `changeCount` check), CoreAudio `mic-in-use` call detection, and Apple `PDFKit`/`NSAttributedString` text extraction (zero `pdftotext`/`unzip` zip-bomb risk). Simplified UI from 8 views to 5 (`Inbox`, `History`, `Dictation`, `Projects`, `Settings`), trimmed config to fresh-install-bootable schema with 3-step onboarding, unified router, and dropped v1 dead weight.
