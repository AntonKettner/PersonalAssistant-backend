# Implementation Plan (v1.0)

Merge-bound code is written by Opus (main loop or Opus subagents, up to 5 in parallel, each in its own worktree). Astra reviews correctness/security; Fable reviews taste. Each slice ends with `typecheck + tests` green, a review, and a local commit; pushing needs user approval.

## Done

- **Slice 1 — Headless meeting sync** (`844d260`): PA backend core, OpenWhispr reader, router, synthesis, triage function, `macos-helper mic-in-use`.

- **Phase A — Voice front-end fork + PA API** (2026-11-28): PA `main` gains `pa.sock` API, voice dispatcher and `pa` CLI (Astra-confirmed). Fork `openwhispr-pa` `pa/main` gains rebrand, updater off, bun toolchain, Soniox, no-speech stop and Command push-to-talk (full upstream suite green, unsigned arm64 DMG builds). Installed to `/Applications/OpenWhispr PA.app` (ad-hoc signed as `com.personalassistant.openwhispr`) beside the stock app, which stays until the user's smoke test and interface review pass; stock-app removal and pushing both repos still need user approval.

## Phase A — Voice front-end fork + PA API (parallel)

| Track | Repo / worktree | Scope | Spec |
| --- | --- | --- | --- |
| A1 Fork bootstrap | `openwhispr-pa` (main checkout) | Rebrand appId/productName, disable updater, bun toolchain install + unsigned arm64 build, upstream tests green | [07 §2](../specs/07-openwhispr-fork.md) |
| A2 Soniox provider | `openwhispr-pa` worktree `soniox` | `sonioxStreaming.js`, meeting + dictation registration, Settings key/model/region, tests | [07 §3](../specs/07-openwhispr-fork.md) |
| A3 No-speech stop | `openwhispr-pa` worktree `no-speech` | Controller evidence source, warning + Keep recording, setting, tests | [07 §4](../specs/07-openwhispr-fork.md) |
| A4 Command bridge | `openwhispr-pa` worktree `command` | Command push-to-talk hotkey, `paCommandBridge.js`, clipboard fallback, tests | [07 §5](../specs/07-openwhispr-fork.md) |
| A5 PA API | `PersonalAssistant` worktree `api` | `pa.sock` server, health handshake, stdin secrets frame, meetings/triage/inbox routes, `POST /api/voice/dispatch` (alias + T3 webhook path), `pa` CLI | [01 §2–3](../specs/01-config-state-middleware.md), [05 §1](../specs/05-voice-dispatch-talkback.md) |

Integration (Opus main loop): merge A2–A4 into `pa/main` after A1, full fork build, smoke test per 07 §6; merge A5 into PA `main`.

## Phase B — PA completion

- **Slice 2b — Downloads triage** ([04](../specs/04-ingest-downloads.md)) + `macos-helper extract-text`.
- **Slice 3 — Talk-Back** ([05 §2+](../specs/05-voice-dispatch-talkback.md)).
- **Slice 4 — PA desktop shell**: Inbox, History (meetings), Projects, Settings, Floating Action Toast; Dictation view and HUD are dropped (owned by the fork, [07 §1](../specs/07-openwhispr-fork.md)). Packaging + DMG ([06](../specs/06-frontend-packaging-testing.md)).

## Deferred

Dated note filenames, OpenWhispr `participants` as routing hints, per-app dictation modes in the fork.
