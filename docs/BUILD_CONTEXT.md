# PersonalAssistant Build Context & Overnight Journal

Sanitized engineering log tracking specifications, Council reviews, architecture decisions, and implementation milestones.

## Status

- **Current Phase:** Phase 1 — v1.0 Full macOS Desktop App Specification Rewrite
- **Target Deliverable:** `PersonalAssistant v1.0` (`PersonalAssistant.app` + `dist/PersonalAssistant-1.0.0-arm64.dmg`), auto-start on boot enabled by default, fully verified and pushed to `origin/main`.

## Council Review Ledger

- **Pre-v1.0 CLI Draft (`10fb2d9`):** Round 1 cancelled prior to completion after user expanded scope to a full macOS desktop app replacing Spokenly (Soniox real-time API) with frontend, backend, middleware, settings, provider failover protection, auto-start on boot, and `.dmg` packaging.
- **v1.0 Spec Rounds:** Pending.

## Key Architecture Decisions

1. **4-Layer Monorepo (`apps/desktop` + `packages/{shared,backend,cli,native}`):** Electron shell + React 19/Tailwind v4 UI communicating over authenticated `127.0.0.1` HTTP/SSE/WS with a compiled Bun arm64 backend and native Swift `macos-helper` binary.
2. **Spokenly Parity with Soniox:** Server-side WebSocket proxy (`Authorization: Bearer <key>` handshake) streaming 16kHz PCM from renderer `AudioWorklet`, custom vocabulary boosting, modes + AI presets, per-app auto-switching, word replacements, Maccy-safe transient paste (`org.nspasteboard.TransientType`), and local history/stats.
3. **Multi-Provider Subscription Failover:** Middleware `ProviderFailoverChain` with SQLite-backed circuit breaker ordering `google` -> `anthropic-opus` (`claude-opus-5-5` first!) -> `codex` (`gpt-6.2-sol`), protecting against Google quota exhaustion.
4. **Secrets & Privacy:** Encrypted Keychain vault (`secrets.enc` via Electron `safeStorage`) synced to backend over authenticated localhost IPC; zero plaintext keys in `config.yaml` or `ps` env; strict repo sanitization.
