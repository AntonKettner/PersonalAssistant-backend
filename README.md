# PersonalAssistant

A lightweight, repo-centric local control plane for macOS that glues together **OpenWhispr**, **Spokenly**, **Hammerspoon**, **Claude Code**, and **T3 Code**.

Instead of running a monolithic global assistant framework, PersonalAssistant keeps meeting context, timelines, and to-dos scoped directly inside each project repository (`~/Projects/*` and `~/Privat/*`).

## Architecture

```text
[OpenWhispr Stop] ──► ingest/openwhispr ──┐
[~/Downloads]     ──► ingest/downloads  ──┼──► core (router, triage, safety, state)
[Spokenly Hotkey] ──► voice/dispatch    ──┘         │
                                                    ├──► Target Repo (.meetings/, .todos/, timeline)
                                                    ├──► T3 Code Webhook / Claude Code (Opus)
                                                    ├──► Interactive Claude Computer-Use Session
                                                    └──► Hammerspoon UI + Talk-Back TTS
```

## Core Capabilities

1. **OpenWhispr Meeting Sync (`ingest/openwhispr`)** — Read-only watcher on OpenWhispr's local SQLite DB that detects finalized recordings, routes transcripts via a 3-tier hybrid router, saves gitignored raw transcripts, and runs Claude Opus to write structured notes, timelines, and safely audited `.todos/` updates. Unsorted calls trigger an interactive triage flow that can scaffold new folders under `~/Privat/` and register them in `routes.yaml`.
2. **Downloads Triage (`ingest/downloads`)** — Watches `~/Downloads`, extracts filename, macOS `kMDItemWhereFroms`, and bounded text/PDF/DOCX previews, and surfaces clickable macOS **Copy / Deny / Move / Open** notifications via Hammerspoon when confidence clears the noise gate.
3. **Spokenly Voice Dispatch (`voice/dispatch`)** — Global hotkey triggers Spokenly voice input and routes by spoken keyword to a T3 Code thread, a matched repo, or an interactive Claude Code `computer-use` session.
4. **Call-Safe Talk-Back (`voice/talkback`)** — Claude `Stop` hook distills completed work into 2–4 spoken sentences via configurable TTS (`macos_say`, `elevenlabs`, or a local TTS command), automatically muting into a clickable notification during active recordings.

## Specifications

See [`specs/`](./specs/00-overview.md) for the full design and implementation plan:

- [`specs/00-overview.md`](./specs/00-overview.md) — Architecture, non-goals, trust & subscription boundaries
- [`specs/01-config-and-state.md`](./specs/01-config-and-state.md) — Config/routes Zod schemas, path & git safety, SQLite state
- [`specs/02-ingest-openwhispr.md`](./specs/02-ingest-openwhispr.md) — Stop detection, transcript rendering, hybrid routing, Opus synthesis, triage
- [`specs/03-ingest-downloads.md`](./specs/03-ingest-downloads.md) — Signal extraction, noise gate, Hammerspoon Copy/Deny bridge
- [`specs/04-voice-and-talkback.md`](./specs/04-voice-and-talkback.md) — Spokenly prefix dispatch, interactive computer-use, call-safe TTS
- [`specs/05-prototype-plan.md`](./specs/05-prototype-plan.md) — Stepwise v0.1 build & verification plan

## Local Paths (Outside Git)

- Config: `~/.config/personal-assistant/config.yaml` and `routes.yaml` (see `config/*.example.yaml`)
- State & backups: `~/.local/state/personal-assistant/`
