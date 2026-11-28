---
id: THR-1
title: Voice commands attach to an existing or a new thread
status: specced
priority: P1
repo: openwhispr-pa + PersonalAssistant
---
## Request
Each voice command (Command push-to-talk) is attached either to an existing thread or to a new thread.

## Draft acceptance
- PA dispatch decides target thread (explicit phrase, active thread, or new) and returns it; the app shows the thread.
- Thread state persisted (PA backend) and listed in the Threads tab.

## Technical spec
Threads are **T3 Code threads**; PA is the bridge (no second agent runtime, never touching T3's event-sourced DB). Requires the T3 Code app running; otherwise a clear "T3 Code not running" state and the old Terminal/clipboard fallback.
- `packages/backend/src/threads/t3.ts` wraps the local `t3` CLI (path configurable, default `~/.t3/bin/t3`): `thread list --project <root> --json`, `thread show <id> --json`, `thread send <id> - --json`, `thread start <root> - --json`, `project add <root>` (only when starting a thread in an unregistered root). argv only, no shell, spoken text only via stdin; Zod-validated JSON; per-call timeouts; max 2 concurrent CLI processes.
- **Projects** = PA routes' `root_path`s (+ `roots.privat`), since the CLI cannot list projects. A background refresher keeps a thread index (30 s TTL) used by dispatch and the Threads view; dispatch never runs `thread list` in the hot path.
- **Target selection** in `voice/dispatch.ts`, after the unchanged computer-use prefix: `thread <query>:` -> unique title match in the index (ambiguous or none -> `rejected` with the candidates, text to clipboard); `weiter|continue|noch was` -> the current voice target thread; project alias prefix -> new thread in that root; otherwise the pinned voice target, else new thread in `roots.privat`. Replaces the webhook path when the CLI works (webhook kept as fallback only when the CLI is unavailable).
- **Delivery semantics**: deadline for thread dispatch 10 s (bridge timeout 12 s); if a `send/start` was attempted and timed out, report `status: "unknown"` with message "may have been delivered — check Threads" and never replay via webhook.
- Schemas (`@pa/shared`): `VoiceDispatchResponseSchema` gains `thread?: { id, title, root, created }` and status `unknown`; reserved words gain `weiter`, `continue`, `noch`; `paCommandBridge.js` HUD adapter carries the thread and shows "Sent to <thread>" with **Open**.
- Voice target: `PUT /api/threads/voice-target`.
- Tests: CLI wrapper vs a fake `t3` script (list/show/send/start, malformed JSON, timeout, not running), dispatch target table incl. ambiguity, timeout-after-write -> unknown.
