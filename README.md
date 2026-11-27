# PersonalAssistant

A repo-centric macOS desktop application (`PersonalAssistant.app` / arm64 `.dmg`) that replaces **Spokenly (`2.18.11`)** with native real-time **Soniox** streaming STT and unifies **OpenWhispr** meeting synthesis, **`~/Downloads`** triage, **T3 Code / Claude Opus** voice dispatch + interactive `computer-use`, and **call-safe Talk-Back TTS**.

Built as a clean 3-process Bun monorepo (`Electron + React 19 / Tailwind v4` ↔ `Single-Writer Bun Backend over 0700 Unix Socket + SQLite WAL` ↔ `Swift macos-helper`), keeping project summaries, timelines, and `.todos/` directly inside each repository (`~/Projects/*` and `~/Privat/*`).

## Key Features

- **Spokenly Replacement & Real-Time Soniox STT:** Toggle dictation hotkey, floating transparent HUD panel with live waveform and streaming Soniox interim/final tokens, custom vocabulary (`context.terms`), multi-language hints, dictation modes with opt-in bounded AI cleanup, per-app auto-mode switching, deterministic word replacements, focus-checked Maccy-safe transient paste (`org.nspasteboard.TransientType`), and searchable history.
- **Subscription Failover Protection (`Google -> Opus 5.5 -> Codex`):** Unified JSON-only provider chain with per-role ordering (`roles.default: [google, anthropic, codex]` failing over to **Anthropic Claude Opus 5.5** first when Google runs out of quota, and `roles.private_content: [anthropic, codex]` keeping private transcripts off unverified-retention providers by default) plus SQLite-persisted cooldowns.
- **Safe OpenWhispr Meeting Sync & Triage:** Per-poll read-only reader on OpenWhispr's local SQLite DB, explicit folder scoping, no-tool JSON-out Opus synthesis applied strictly by Bun (with path confinement, `git check-ignore`, pre-edit backups, and applied-diff audit tables), plus one-click Inbox Triage (`Attach` or `New Project`).
- **Downloads Triage:** Watches `~/Downloads`, extracts filename, macOS `kMDItemWhereFroms`, and native Apple `PDFKit`/`NSAttributedString` text previews via `macos-helper`, suppresses unrelated noise, and raises a floating toast with clickable **Copy / Move / Deny**.
- **Voice Dispatch & Call-Safe Talk-Back:** Spoken prefix routing to T3 Code webhook threads (or interactive Terminal Claude at repo root) and interactive Claude Code `computer-use` (`computer`/`screen`), plus a non-blocking Claude `Stop` hook TTS engine guarded by CoreAudio `mic-in-use`.
- **Native macOS Packaging:** Menu bar tray app with 5 focused views (`Inbox`, `History`, `Dictation`, `Projects`, `Settings`), Keychain (`safeStorage`) vault, 3-step first-run onboarding, and automatic launch at user login enabled by default once installed.

## Specifications & Engineering Context

- [`specs/00-overview.md`](./specs/00-overview.md) — Architecture, threat model, verified external contracts, privacy policy
- [`specs/01-config-state-middleware.md`](./specs/01-config-state-middleware.md) — Zod schemas, Unix socket transport, provider adapter table, SQLite WAL state
- [`specs/02-dictation-spokenly-soniox.md`](./specs/02-dictation-spokenly-soniox.md) — Spokenly parity, Soniox WebSocket protocol, focus-safe Maccy paste, `macos-helper`
- [`specs/03-ingest-openwhispr.md`](./specs/03-ingest-openwhispr.md) — Account-scoped OpenWhispr polling, unified router, JSON-out Opus synthesis, triage
- [`specs/04-ingest-downloads.md`](./specs/04-ingest-downloads.md) — Hash-free seeding, native PDFKit/DOCX extraction, atomic Copy/Move/Deny
- [`specs/05-voice-dispatch-talkback.md`](./specs/05-voice-dispatch-talkback.md) — T3 webhook & safe `computer-use` launcher, CoreAudio call-safe Talk-Back
- [`specs/06-frontend-packaging-testing.md`](./specs/06-frontend-packaging-testing.md) — 5-view React UI, Electron security, macOS signing/DMG build, test matrix
- [`docs/BUILD_CONTEXT.md`](./docs/BUILD_CONTEXT.md) — Sanitized overnight engineering journal & council review ledger
