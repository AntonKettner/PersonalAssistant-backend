---
id: AST-1
status: specced (council round 1: Opus 6, Sol 6.5, Gemini 5.5 → blockers resolved below)
priority: P0
repo: openwhispr-pa (+ PersonalAssistant backend only if a route endpoint is missing)
workstream: W3
---

# AST-1 — Personal Assistant Home: assistant core, lanes, history

Concept §3 (CONCEPT-1). User decision: assistant history is kept by Personal Assistant; delegated work is a normal T3 Code thread linked from the session. Amends LLM-1's "no in-app chat".

## Shared contract (landed as a stub on the base branch before W3/W4/W5 start)
- **Ask:** IPC `assistant-ask` with `{ text: string; source: "home" | "meeting" | "panel" | "dictation" | "wakeword"; noteId?: number; sessionId?: string; spoken?: boolean; lane?: "quick" | "full" | "delegate" }` → resolves **immediately on acceptance** with `{ ok: true, sessionId, requestId }` or `{ ok: false, error }`. Preload: `window.electronAPI.assistantAsk`.
- **Events:** main → all windows on channel `assistant-event`, preload `onAssistantEvent(cb) → unsubscribe`. Payload `{ sessionId, requestId, type: "status" | "delta" | "done" | "error" | "thread", lane?, model?, step?, text?, thread?: { threadId, link, title, delivery: "created" | "unknown" } }`. Exactly one terminal event (`done` or `error`) per request.
- **Cancel:** IPC `assistant-cancel(requestId)` (reuse the agent stream request registry pattern).
- **Open a session from any window:** IPC `assistant-open-session(sessionId)` → main shows the control panel, stores a pending focus and sends `assistant-focus-session`; the Home view calls `assistant-consume-focus` on mount (same pattern as `pa-threads-open` / `pa-threads-consume-focus` in `src/helpers/paThreadsIpc.js`). The renderer-only DOM event from W2's `assistantBridge.ts` is replaced by this IPC at integration.
- **Main module:** `src/helpers/assistant/service.js` → `createAssistantService(deps)` with `ask(request) → { sessionId, requestId }`, `cancel(requestId)`, `on("event", cb)`. W4 consumes it in main; until wired it takes an injected `{ ask, cancel, on }`.
- **Input bar:** the vendored `src/vendor/text-and-speech-input/` (one commit from W2, cherry-picked onto base).

## Behaviour
- **Home view** (opened from the sidebar logo; W1 owns the nav entry): Today strip (next 3 calendar events with "Record" / "Brief me", the meeting recording now, threads waiting for input, last 3 dictations), the conversation of the current session, a collapsible history list (rename/delete), and the input bar (variant `chat`).
- **Lanes** — fixed roles from LLM-1, no new role settings:
  - **Quick** → Fast role (new scope `assistantQuick`), **Full** → Full role (new scope `assistantFull`). Add both scopes everywhere scopes are declared (`SCOPE_ROLES`/`SCOPE_SURFACES` in `subscriptionLlm.js`, `src/config/subscriptionModels.ts`, `src/types/electron.ts`, the usage-ledger surface list).
  - **Routing:** forced lane chip or obvious verbs ("draft", "write", "brief me", "summarize" → Full; "fix", "implement", "in repo …" → Delegate) skip the router. Otherwise one streaming Fast call whose **first line is `LANE: quick | full | delegate:<routeId>`** followed by the answer; abort at once when the line is not `quick`, re-ask Full with the same context, or delegate. No JSON wrapper, so Quick answers stream (and TTS can start early).
  - **Delegate:** the router gets the PA routes table (aliases/projects from the PA backend; add a small read endpoint only if none exists) and returns a `routeId`; start the thread with the existing thread-start API for that route (`POST /api/threads` / `startIn`). Show a thread card; if the backend cannot confirm a thread id, show `delivery: "unknown"` ("may have been delivered — check Threads") and never retry automatically.
- **Context before the call** (the subscription CLIs run with tools off), account-scoped and bounded per source, total ≤ 12k chars, skipped entirely for Delegate:
  - Calendar: deterministic lookup (today ± 1 day; "next meeting" answered from data, the model only phrases it).
  - Meetings: notes FTS with stopwords dropped and remaining tokens **OR-ed, bm25-ranked** (today's query ANDs every token), plus a transcript search — add an FTS5 index over `notes.transcript` text (or segment text) so hits carry a segment timestamp.
  - Dictations: add an FTS5 index (or a bounded `LIKE` fallback) over `transcriptions`; recent-N when the query has no hit.
  - Vector search only when the semantic sidecar is already warm.
  - Threads: titles and states; the current meeting when `noteId` is given.
  - **Citations:** answers cite `[meeting:<id>@<ms>]` / `[dictation:<id>]`; the renderer only links ids that were in the retrieved set.
- **Latency:** cache the Claude `auth status` result for 5 min in `subscriptionLlm.js` (invalidate on an auth error). Target: first words < 3 s warm; measure and report cold and warm time-to-first-token.
- **Actions in v1:** delegate only (start/stop recording already lives in the Today strip and top bar).
- **History storage:** reuse the existing `agent_conversations` / `agent_messages` tables (`database.js` ~1489) with a `kind = 'assistant'` marker if the schema fits; otherwise new tables — decide in the first commit and say why.

## Acceptance
- Unit tests: lane header parsing and fallbacks (missing/garbled header → quick answer as text), verb shortcuts, context caps and OR-query building, citation filtering, session persistence, IPC validation, one terminal event per request, cancel.
- In the running app: "When is my next meeting?" → quick answer with model chip; "Draft the follow-up mail for today's meeting" → Full streams with citations; "fix the README typo in <route>" → thread card that opens the T3 thread.
