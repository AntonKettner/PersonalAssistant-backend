---
id: AST-1
status: draft
priority: P0
repo: openwhispr-pa (+ PersonalAssistant backend if the delegate lane needs it)
workstream: W3
---

# AST-1 — Personal Assistant Home: assistant core, lanes, history

Concept §3 (CONCEPT-1). User decision: assistant history is kept by Personal Assistant; delegated work is a normal T3 Code thread linked from the session.

## Behaviour
- The Home view (opened from the sidebar logo) becomes the assistant: a **Today strip** (next 3 calendar events with "Record" / "Brief me", the meeting recording now, threads waiting for input, last 3 dictations), the **conversation** of the current session, a **history** list (collapsible, newest first, rename/delete), and the **input bar** (`text-and-speech-input`, variant `chat`, vendored under `src/vendor/text-and-speech-input/` exactly like W2 does — same files, so the merge is clean).
- One request flows through **lanes**:
  - **Quick** (role from setting `assistantQuickRole`, default Fast/Haiku): look-ups and one-liners, < 3 s target.
  - **Full** (`assistantFullRole`, default Full/Opus 5.5): composing across sources; streams.
  - **Delegate**: work in repos/tools or anything long → a T3 Code thread through the PA backend (reuse the existing thread-start / voice-dispatch path; the session shows a thread card with status and "Open", which opens it in the Threads tab).
  - Routing: one Fast call with a router prompt returns `{ lane, answer? }`; if the lane is quick it answers in the same call; full re-asks the Full role with the same context; delegate never answers itself. The user can force a lane with chips. Every answer shows a chip `Model · seconds`.
- **Context, not tools.** The subscription CLIs run with tools disabled (LLM-1), so the service retrieves context before the call: the top meetings/dictations for the question from the existing local search (FTS / vector search in `database.js`), the calendar window (today ± 1 day), thread titles and states, the current meeting when `noteId` is given. Cap the context (e.g. 12k chars), cite sources as links (meeting id + timestamp) in the answer.
- **Actions** (v1 only these, each confirmed in the UI): start/stop a meeting recording, delegate to a thread. Other actions are follow-ups.
- History lives in the app's SQLite (new tables or the existing chat-conversation storage if it fits; the old Chat view is retired by W1). Sessions survive restarts.

## Contract used by other workstreams
- Renderer → main IPC `assistant-ask` with `{ text: string; source: "home" | "meeting" | "panel" | "dictation" | "wakeword"; noteId?: number; sessionId?: string; spoken?: boolean; lane?: "quick" | "full" | "delegate" }` → `{ ok: boolean; sessionId?: string; error?: string }`. Exposed in preload as `window.electronAPI.assistantAsk` (W2 already calls it from the meeting input bar via `src/utils/assistantBridge.ts`).
- Main process module `src/helpers/assistant/service.js` exporting `createAssistantService(deps)` with `ask(request) → Promise<{ sessionId }>` and an EventEmitter-style `on("event", cb)`; events `{ sessionId, requestId, type: "status" | "delta" | "done" | "error" | "thread", lane?, model?, text?, step?, thread? }`. `step` is a short human string ("Searching meetings…", "Asking Haiku…", "Starting a thread…"). W4 (panel, overlay, talk-back) consumes exactly this.
- Renderer event `assistant-open-session` (`detail.sessionId`) navigates to Home and opens that session.

## Usage and visibility
- New subscription scopes `assistantQuick` (fast) and `assistantFull` (full) in `subscriptionLlm.js`, recorded in the usage ledger, so Insights → AI activity lists every assistant call.

## Acceptance
- Unit tests: lane router parsing and fallbacks, context assembly caps, session persistence, IPC validation.
- In the running app: ask "When is my next meeting?" → quick answer with model chip; ask for a draft → full answer streams; ask "fix the README typo in repo X" → thread card that opens the T3 thread.
