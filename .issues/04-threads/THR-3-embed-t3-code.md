---
id: THR-3
title: "Threads tab embeds T3 Code with a slim voice rail"
status: verified (staging 2026-11-28)
priority: P1
repo: openwhispr-pa
supersedes: the THR-1 native thread list/reader (THR-1 delivery and the voice target stay)
---
## Decision (user, 2026-11-28)
No second chat or agent runtime in Personal Assistant. T3 Code is the LLM workspace (threads, projects, tools, providers through the installed CLIs). The Threads tab shows T3 Code itself; Personal Assistant is the voice and meeting front-end that feeds it. Upstream's Chat tab is hidden (PA_HIDE_UPSTREAM_CHROME).

## Acceptance
- The Threads tab shows the T3 Code web client (`https://app.t3.codes`) in an embedded view filling the content area. The user signs in once; the session persists across restarts.
- "Open" on a voice-command toast, or a thread link from PA, navigates the embedded view to that thread's `https://app.t3.codes/threads/<env>/<thread>` URL (as returned by `t3`) and switches to the Threads tab.
- A slim collapsible rail (≤ 280 px) beside it shows: the current voice target thread (from PA), thread categories (THR-2), the last voice commands with delivery status, and "Open in T3 Code app". Selecting a rail thread navigates the embedded view.
- When T3 Code isn't reachable or signed out, the embedded page shows its own state; the rail still works from PA data. Offline shows a calm retry state, not a blank pane.

## Technical spec
- Main: one `WebContentsView` per main window, persistent partition `persist:t3code`, attached when the Threads tab is active and hidden (not destroyed) otherwise. Bounds follow a renderer placeholder element (ResizeObserver -> IPC `t3view-set-bounds`).
- Security:
  - `contextIsolation`, `sandbox`, no preload, `nodeIntegration: false`.
  - `will-navigate` and `setWindowOpenHandler` allow only `https://app.t3.codes/*` plus T3 Code's sign-in origins (discovered from the redirect chain at first sign-in and pinned in a constant). Anything else opens in the default browser.
  - Permission requests are denied, except clipboard-write.
- Navigation API: IPC `t3view-open(url)` validated against `^https://app\.t3\.codes/threads/[A-Za-z0-9_-]+/[A-Za-z0-9_-]+$` (same rule as `pa-threads-open-in-t3`); "Open in T3 Code app" uses `shell.openExternal` with the same validated URL.
- Remove the native thread list/reader from `ThreadsPanel`; keep voice target, categories and delivery history in the rail (existing `paThreads*` IPC).
- Tests: URL validation, navigation guard decisions (pure function), bounds math; manual check of sign-in persistence in the packaged app.
