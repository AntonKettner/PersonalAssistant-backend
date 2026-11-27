# PersonalAssistant Build Context & Overnight Journal

Sanitized engineering log tracking specifications, Council reviews, architecture decisions, and implementation milestones.

## Status

- **Current Phase:** Phase 2 — Council Round 4 Review (Fable R3 Root Fixes Applied)
- **Target Deliverable:** `PersonalAssistant v1.0` (`PersonalAssistant.app` + `dist/PersonalAssistant-1.0.0-arm64.dmg`), launching at user login by default once installed, verified and pushed to `origin/main`.

## Council Review Ledger

| Round | GPT Sol (`gpt-6.2-sol`) | Claude Opus (`claude-opus-5-5`) | Gemini 4 Neon (`gemini-pro-orchestrator-neon`) | Fable (`claude-fable-5-2`) | Outcome |
| --- | --- | --- | --- | --- | --- |
| R1 (`553205b`) | `5.5/10` | `6.6/10` | `7.2/10` | `~6/10` (shape) — genuine defects + root simplification needed | Applied root architecture fixes |
| R2 (`905152c`) | `7.1/10` | `7.8/10` | `8.3/10` | `~7.5/10` (converging) — compile schemas/DDL, unify invariants, resolve untrusted-input tool safety | Built `packages/shared` + hardened specs for R3 |
| R3 (`1bf7414`) | `8.0/10` | `8.4/10` | `9.0/10` | `8.3/10` (architecture approved; awaiting R4 root fixes) | Applied 12 root fixes & compiled contract hardening |

### Round 3 -> Round 4 Root Fixes Applied
1. **Compiled Contract Hardening (`packages/shared`):** Deleted `providers.roles.untrusted_content` in favor of derived `getUntrustedProviders(cfg)` from `TOOL_FREE_PROVIDERS`, switched `providers` to `chain: [google, anthropic, codex]`, folded all cross-field invariants, strict unknown-key checks, subpath safety, and unified alias/reserved-word collision checks into `.superRefine()` on `ConfigSchema` & `RoutesFileSchema`, added `validateRoutesAgainstConfig()`, flattened `SynthesisOutputSchema` (`todo_adds`, `todo_completes`), generated SQL `CHECK` constraints dynamically in `sql.ts`, added FK on `triage_items`, added `deferred_talkbacks.raw_text` + nullable `spoken_text`, and extracted `buildProviderEnv()` & `canonicalizePath()` into `packages/shared`.
2. **Process-Lifetime Locking & Containment Without Case Logic:** Replaced `backend.pid` with kernel-released `PRAGMA locking_mode = EXCLUSIVE` on `state.db` prior to touching `pa.sock`; switched path confinement to exact comparisons over `fs.realpathSync.native` on roots and nearest existing ancestors.
3. **Per-Process CoreAudio Input & Dictation UX Fixes:** Switched `macos-helper mic-in-use` to `kAudioHardwarePropertyProcessObjectList` + `kAudioProcessPropertyIsRunningInput` (`activeBundleIds` excluding PA PIDs); raised default `cleanup_deadline_ms` to `8000` (single attempt per call) with hotkey during `finishing` immediately delivering raw text; added `1000ms` `/stop` drain timeout, explicit `MediaStreamTrack.stop()` cleanup, and exit `4` + `defer` clipboard restore for `--send` post-paste aborts.
4. **Pipeline Root Fixes & Scope Cut:** Split `talkback.mode` / `hook_mode` into `talkback.pipeline` / `talkback.hooks`, always playing manual `[Listen]` with lazy distillation (`409` only while dictating); cut `.docx`/`.rtf` content preview from v1.0 (`PDFKit` + plain text only); defined user vs `<!-- pa:n<id> -->` todo ownership with idempotent crash re-run and auto `git-path info/exclude` append; made Download Copy/Move idempotent by `file_sha256` with `com.apple.quarantine` preservation; scoped OpenWhispr/Downloads seeding per folder and directory.
