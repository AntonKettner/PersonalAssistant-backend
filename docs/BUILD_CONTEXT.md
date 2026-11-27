# PersonalAssistant Build Context & Overnight Journal

Sanitized engineering log tracking specifications, Council reviews, architecture decisions, and implementation milestones.

## Status

- **Current Phase:** Phase 2 — Council Round 5 Review (Final Spec Gate)
- **Target Deliverable:** `PersonalAssistant v1.0` (`PersonalAssistant.app` + `dist/PersonalAssistant-1.0.0-arm64.dmg`), launching at user login by default once installed, verified and pushed to `origin/main`.

## Council Review Ledger

| Round | GPT Sol (`gpt-6.2-sol`) | Claude Opus (`claude-opus-5-5`) | Gemini 4 Neon (`gemini-pro-orchestrator-neon`) | Fable (`claude-fable-5-2`) | Outcome |
| --- | --- | --- | --- | --- | --- |
| R1 (`553205b`) | `5.5/10` | `6.6/10` | `7.2/10` | `~6/10` (shape) — genuine defects + root simplification needed | Applied root architecture fixes |
| R2 (`905152c`) | `7.1/10` | `7.8/10` | `8.3/10` | `~7.5/10` (converging) — compile schemas/DDL, unify invariants, resolve untrusted-input tool safety | Built `packages/shared` + hardened specs for R3 |
| R3 (`1bf7414`) | `8.0/10` | `8.4/10` | `9.0/10` | `8.3/10` (architecture approved; awaiting R4 root fixes) | Applied 12 root fixes & compiled contract hardening |
| R4 (`0d232b9`) | `8.5/10` | `8.9/10` | `9.5/10` | `8.8/10` (withheld pending R5 choke-point fixes) | Landed R4 choke points (`loadValidated`, `.git`/symlink path checks, state tables, Response DTOs) |

### Round 4 -> Round 5 Choke-Point Fixes Applied
1. **Single Settings & Cross-File Choke Point (`loadValidated`):** Validates `config` + `routes` + `validateRoutesAgainstConfig` behind one mutex and atomic `0600` write across startup (exiting non-zero without restart loop), `PUT /api/config`, `PUT /api/routes`, `fs.watch` reload (retaining last-good pair + emitting `hud.alert`), and `new_project` before `mkdir`; enforces `AbsolutePathSchema` on root/watch paths and adds `hey`/`ok` to `DISPATCH_RESERVED_WORDS`.
2. **Single Path & `.git` Safety Boundary:** `validateRelativeSubpath` and `resolveSafePath` reject any `.git` path segment case-insensitively; `canonicalizePath` walks ancestors with `lstatSync(..., { throwIfNoEntry: false })` and fails closed on dangling symlinks; OpenWhispr synthesis applies `resolveSafePath` to all four repo paths.
3. **Model Output Bounds & Simplified Ownership:** Added `meetingClassificationSchema`/`downloadClassSchema` factories, `toSingleLine()` sanitization with bounded `z.iso.date()` / `.max(50)` schemas, and simplified todo ownership (PA owns open `<!-- pa:n<id> -->` lines, user owns `[x]` or untagged lines, deduplicating existing note adds).
4. **State Machine Tables & Compiled DTOs:** Exported `STATE_DB_OPEN_PRAGMAS` (`EXCLUSIVE`, `WAL`, `foreign_keys = ON`) from `sql.ts`, removed cooldown penalty for `invalid_output` via explicit error-kind and note-status transition tables, fixed Downloads Move recovery order & quarantine-mismatch `-2` publish + `deny` on vanished files, and compiled the 7 camelCase Response DTO schemas.
