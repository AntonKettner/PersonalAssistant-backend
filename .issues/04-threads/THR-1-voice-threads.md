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
Threads are **T3 Code threads**; PA is the bridge (no second agent runtime, no direct writes to T3's event-sourced DB).
- PA backend `packages/backend/src/threads/t3.ts`: wraps the local `t3` CLI (`~/.t3/bin/t3`, path configurable): `t3 thread list --json`, `t3 thread show <id> --json`, `t3 thread send <id> - --json` (message on stdin), `t3 thread start <projectDir> - --json`, project list. argv only, no shell; spoken text only via stdin; timeouts; JSON validated with Zod. Unavailable CLI -> clear error state.
- Dispatch (`voice/dispatch.ts`) target selection, in order: explicit `thread <query>:` -> best title match in the matched/any project; `weiter|continue|noch was:` -> the current **voice target** thread; project alias prefix -> new thread in that project's root (route `root_path`); otherwise the pinned voice target if set, else new thread in the general root. Replaces the HMAC webhook path when the CLI is available (webhook stays as fallback).
- Response gains `thread: { id, title, projectId, created: boolean }`; the app shows a toast "Sent to <thread>" with "Open".
- Voice target: `PUT /api/threads/voice-target` (thread id or null), set from the Threads view.
- Tests: CLI wrapper against a fake `t3` script (list/show/send/start, malformed JSON, timeout), dispatch target selection table.
