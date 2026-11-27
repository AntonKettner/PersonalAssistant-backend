# PersonalAssistant

A repo-centric macOS desktop application (`PersonalAssistant.app` / arm64 `.dmg`) that replaces **Spokenly (`2.18.11`)** with native real-time **Soniox** streaming STT and unifies **OpenWhispr** meeting synthesis, **`~/Downloads`** triage, **T3 Code / Claude Opus** voice dispatch + interactive `computer-use`, and **call-safe Talk-Back TTS**.

Built as a clean 3-process Bun monorepo (`Electron + React 19 / Tailwind v4` ↔ `Single-Writer Bun Backend over 0700 state dir / 0600 Unix Socket + flock backend.lock + SQLite WAL` ↔ `Swift macos-helper`), with single-source-of-truth compiled contracts in [`packages/shared`](./packages/shared/src/schemas.ts).

## Key Features

- **Spokenly Replacement & Real-Time Soniox STT:** Toggle dictation hotkey, floating transparent HUD panel with live waveform and streaming Soniox interim/final text, custom vocabulary (`context.terms`), multi-language hints, dictation modes with opt-in bounded AI cleanup (`cleanup_deadline_ms: 8000` + hotkey escape), per-app auto-mode switching, deterministic word replacements, focus-checked Maccy-safe transient paste (`org.nspasteboard.TransientType`), and searchable history.
- **Subscription Failover Protection (`Google -> Opus 5.5 -> Codex`):** Unified JSON-only provider runner using `providers.chain: [google, anthropic, codex]` for trusted dictation cleanup (failing over to **Anthropic Claude Opus 5.5** first on Google quota exhaustion), while untrusted transcripts, previews, and speech distillation derive strictly from enabled `TOOL_FREE_PROVIDERS` (`anthropic`, `claude --tools ""`) with SQLite-persisted cooldowns.
- **Safe OpenWhispr Meeting Sync & Triage:** Per-poll read-only reader on OpenWhispr's local SQLite DB, per-folder seeding, no-tool JSON-out Opus synthesis applied strictly by Bun (with write-time confinement, append-only `appendGitExclude()`, tracked-file safety gating, pre-edit backups, `<!-- pa:n<id> -->` todo markers, and Markdown audit tables), plus one-click Inbox Triage (`Attach`, `New Project`, `Dismiss`).
- **Downloads Triage:** Watches `~/Downloads` per directory, extracts filename, macOS `kMDItemWhereFroms`, plain-text slices, and native Apple `PDFKit` previews via `macos-helper` (`.docx`/`.rtf` routed by filename + `WhereFroms`), suppresses unrelated noise, and surfaces a floating toast with clickable **Copy / Move / Deny** (idempotent resolve preserving `com.apple.quarantine`).
- **Voice Dispatch & Call-Safe Talk-Back:** Spoken prefix routing to T3 Code webhook threads (or interactive Terminal Claude at repo root) and interactive Claude Code `computer-use` (`computer:` / `screen,`), plus a non-blocking Claude `Stop` hook TTS engine guarded by per-process CoreAudio `kAudioProcessPropertyIsRunningInput` (`[Listen]` always plays on demand unless dictating).
- **Native macOS Packaging:** Menu bar tray app with 5 focused views (`Inbox`, `History`, `Dictation`, `Projects`, `Settings`), Keychain (`safeStorage`) vault, 3-step first-run onboarding with cloud disclosures, and automatic launch at user login enabled by default once installed.

## Specifications & Contracts

- [`packages/shared/src/schemas.ts`](./packages/shared/src/schemas.ts) — Compiled Zod 4 schemas (`.superRefine` invariants, `AbsolutePathSchema`, `sanitizeSynthesis`), config/route validators, API & SSE DTOs
- [`packages/shared/src/sql.ts`](./packages/shared/src/sql.ts) — Ordered `STATE_DB_OPEN_PRAGMAS`, SQLite WAL migrations & resting-state status constants
- [`packages/shared/src/env.ts`](./packages/shared/src/env.ts) — Allowlisted subprocess environment builder (`buildProviderEnv`)
- [`packages/shared/src/paths.ts`](./packages/shared/src/paths.ts) — Pure lexical `loadValidated()`, `canonicalizePath()`, and `assertConfinedPath()`
- [`packages/shared/src/lock.ts`](./packages/shared/src/lock.ts) — Kernel-released non-blocking `flock` lock via `bun:ffi` (`@pa/shared/lock`)
- [`specs/00-overview.md`](./specs/00-overview.md) — Architecture, 4 core invariants, threat model, verified external contracts
- [`specs/01-config-state-middleware.md`](./specs/01-config-state-middleware.md) — `backend.lock` single-writer startup, `pa.sock` transport, canonical API table, provider runner contract, safety primitives
- [`specs/02-dictation-spokenly-soniox.md`](./specs/02-dictation-spokenly-soniox.md) — Spokenly parity, Soniox WebSocket protocol, focus-safe Maccy paste, `macos-helper`
- [`specs/03-ingest-openwhispr.md`](./specs/03-ingest-openwhispr.md) — Account/folder-scoped OpenWhispr polling, unified router, JSON-out Opus synthesis, triage
- [`specs/04-ingest-downloads.md`](./specs/04-ingest-downloads.md) — Per-dir hash-free seeding, native `PDFKit` preview, invariant-based idempotent Copy/Move/Deny
- [`specs/05-voice-dispatch-talkback.md`](./specs/05-voice-dispatch-talkback.md) — T3 webhook & neutral voice launcher, per-process CoreAudio Talk-Back
- [`specs/06-frontend-packaging-testing.md`](./specs/06-frontend-packaging-testing.md) — 5-view React UI, Electron security policy, macOS signing/DMG build, test matrix
- [`specs/07-openwhispr-fork.md`](./specs/07-openwhispr-fork.md) — OpenWhispr PA fork: Soniox, no-speech meeting stop, push-to-talk command bridge
- [`docs/IMPLEMENTATION_PLAN.md`](./docs/IMPLEMENTATION_PLAN.md) — Slice plan and parallel tracks
- [`docs/BUILD_CONTEXT.md`](./docs/BUILD_CONTEXT.md) — Sanitized overnight engineering journal & council review ledger
