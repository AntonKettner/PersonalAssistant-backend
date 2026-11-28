---
id: THR-1
title: Voice commands attach to an existing or a new thread
status: verified (staging 2026-11-28)
priority: P1
repo: openwhispr-pa + PersonalAssistant
---
## Request
Each voice command (Command push-to-talk) is attached either to an existing thread or to a new thread.

## Draft acceptance
- PA dispatch decides target thread (explicit phrase, active thread, or new) and returns it; the app shows the thread.
- Thread state persisted (PA backend) and listed in the Threads tab.

## Technical spec
Threads are **T3 Code threads**; PA is the bridge (no second agent runtime, no writes to T3 state). Requires T3 Code running; otherwise a clear "T3 Code not running" state and the old Terminal/clipboard fallback.
- `packages/backend/src/threads/t3.ts` wraps the `t3` CLI (path configurable via `threads.t3_cli`, resolved like other CLIs, spawned with the allowlisted env from README; `threads.t3_base_dir`, when set, is passed as `--base-dir` to every call): `thread list --project <verified projectId> --json`, `thread show <id> --messages N --json`, `thread send <id> - --json`, `thread start <verified projectId> - --json`, `project add <root>`. argv only, spoken text only via stdin, Zod-validated JSON (shapes in README Verified facts), per-call timeouts, max 2 concurrent.
- **Project binding**: each canonical PA root (routes' `root_path` + `roots.privat`, deduplicated) is bound to a T3 project id whose workspace root equals it exactly, read **read-only** from T3's state DB (`threads.t3_state_db`, default `<t3_base_dir or ~/.t3>/userdata/statev2.sqlite`; `projection_projects` rows with `deleted_at IS NULL AND archived_at IS NULL`; schema-checked; on mismatch the binding is "unverified" and thread features for that root are disabled). Missing root -> `t3 project add <root>` on first use, then re-read. A root only covered by an enclosing project never uses the enclosing one. Sends and category assignments validate `thread.projectId == bound id`.
- **Index**: background refresher (30 s TTL) per bound project; dispatch never lists in the hot path.
- **Target selection** in `voice/dispatch.ts`, after the unchanged computer-use prefix: `thread <query>[,:]` -> unique title match (ambiguous/none -> `rejected` with candidates); `weiter|continue|noch was` + `,`/`:` -> current voice target (none set -> `rejected`); project alias prefix -> new thread in that root; otherwise pinned voice target, else new thread in `roots.privat`. The webhook path remains only as fallback when the CLI is unavailable.
- **Delivery semantics**: thread dispatch deadline 10 s, bridge timeout 12 s. Failures before submission -> `rejected` (clipboard fallback). After submission (CLI timeout, disconnect, malformed ack) -> `unknown`: no webhook replay; the text is still copied to the clipboard with the notice "may have been delivered — check Threads" (a clipboard copy is not a resend).
- Schemas (`@pa/shared`): response gains `thread?: { id, title, root, created }` and status `unknown`; reserved words `weiter`, `continue`, `noch`; roots canonicalized (no `~`). `paCommandBridge.js` -> `paCommandHotkey.js` carry `thread` and `unknown` to a renderer toast ("Sent to <thread>" + **Open**).
- Voice target: `PUT /api/threads/voice-target`. PA specs 05 and 07 updated with this behavior.
- Tests: wrapper vs a fake `t3` script (list/show/send/start, malformed JSON, timeout, not running), binding incl. enclosing project, dispatch target table incl. ambiguity, pre- vs post-submission failures.
- Config (`ConfigSchema`, strict): optional `threads: { t3_cli?, t3_base_dir?, t3_state_db? }`.
