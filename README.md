# PersonalAssistant

A full-blown, repo-centric macOS desktop application (`PersonalAssistant.app` / `.dmg`) that replaces **Spokenly** (with native real-time **Soniox** API support) and unifies **OpenWhispr** meeting synthesis, **`~/Downloads`** triage, **T3 Code / Claude Opus** voice dispatch + interactive `computer-use`, and **call-safe Talk-Back TTS**.

Built on a clean 4-layer Bun monorepo (`Electron + React/Tailwind` ↔ `Loopback Middleware + ProviderFailoverChain` ↔ `Bun Backend + SQLite` ↔ `Swift macos-helper`), keeping project context, summaries, timelines, and `.todos/` directly inside each repository (`~/Projects/*` and `~/Privat/*`).

## Key Features

- **Spokenly Replacement & Real-Time Soniox STT:** Global dictation hotkey, floating transparent HUD pill with live waveform and streaming Soniox interim/final tokens, custom vocabulary boosting, modes & AI cleanup presets, per-app auto-mode switching, word replacements, Maccy-safe transient paste (`org.nspasteboard.TransientType`), searchable history, and stats.
- **Automatic Multi-Provider Subscription Failover:** Ordered `ProviderFailoverChain` middleware with circuit breaker + quota/429 detection. When Google quota runs out, requests automatically fail over to **Anthropic Claude Opus 5.5** first (then Codex), logging events and alerting the UI.
- **OpenWhispr Meeting Sync & Triage:** Read-only watcher on OpenWhispr's local SQLite DB detects recording stop, routes via 3-tier hybrid classifier, saves gitignored raw transcripts, and runs Claude Opus to write structured summaries, timelines, and audited `.todos/` updates. Unsorted calls launch interactive triage (`[A]` attach, `[B]` scaffold `~/Privat/<Name>/`, `[C]` new git repo, `[D]` personal note).
- **Downloads Triage:** Watches `~/Downloads`, extracts filename, macOS `kMDItemWhereFroms`, and bounded text/PDF/DOCX previews, suppresses noise below confidence threshold, and shows a floating action toast with clickable **Copy / Move / Open / Deny**.
- **Voice Dispatch & Call-Safe Talk-Back:** Spoken prefix routing to T3 Code threads or interactive Claude Code `computer-use` sessions (`computer`/`screen`), plus a Claude `Stop` hook TTS engine that mutes automatically into a deferred `[Listen]` toast during active calls.
- **Native macOS App & Auto-Start:** Tray menu bar app with 8 dashboard/settings views, macOS Keychain (`safeStorage`) secret vault, auto-start on boot enabled by default, and packaged arm64 `.dmg`.

## Specifications & Context

- [`specs/00-overview.md`](./specs/00-overview.md) — Architecture, trust boundaries, subscription & failover thesis
- [`specs/01-config-state-middleware.md`](./specs/01-config-state-middleware.md) — Zod schemas, middleware, `ProviderFailoverChain`, SQLite WAL state
- [`specs/02-dictation-spokenly-soniox.md`](./specs/02-dictation-spokenly-soniox.md) — Spokenly parity, Soniox WebSocket STT, modes, Maccy-safe paste
- [`specs/03-ingest-openwhispr.md`](./specs/03-ingest-openwhispr.md) — Stop detection, 3-tier routing, Opus synthesis, interactive triage
- [`specs/04-ingest-downloads.md`](./specs/04-ingest-downloads.md) — Signal extraction, noise gate, Copy/Deny floating toast
- [`specs/05-voice-dispatch-talkback.md`](./specs/05-voice-dispatch-talkback.md) — Voice keyword dispatch, `computer-use`, call-safe TTS
- [`specs/06-frontend-packaging-testing.md`](./specs/06-frontend-packaging-testing.md) — React UI, Electron shell, `.dmg` build, test matrix
- [`docs/BUILD_CONTEXT.md`](./docs/BUILD_CONTEXT.md) — Living engineering journal & council review ledger
