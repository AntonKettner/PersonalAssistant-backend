---
id: AST-5
title: Home redesign — 15 versions that show what PA can do and what's going on
status: in-progress (merged app 5ed0ea97b + home to-do actions c6a3d39a6; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa
---
## Request (voice note 2026-12-01)
"Same with 15 different versions of the Personal Assistant Home. It does not really reflect what it can do, what is currently going on, the threads and the chat wishes, and is rather painful to deal with currently."

## Pointers
- `src/components/assistant/AssistantHome.tsx`, `TodayStrip.tsx`, `AssistantHistoryList.tsx`, `MeetingAskSheet.tsx`; mounted in `ControlPanel.tsx` (`activeView === "home"`).
- Data to surface: running/waiting T3 threads (Threads tab data, `paThreadsIpc.js`), chat wishes (open/partly per project), meetings (recording / waiting to be sorted / Inbox, see MTG-8), assistant chat, today (calendar), capabilities (voice commands, dictation, meetings, threads).
- Related: NAV-2 (Home is the start page, title row reads Home), THR-4 (chat wishes redesign — keep the two consistent), INS-2 (usage pace bars could appear as a compact strip).

## Process
1. 15 distinct versions as a static gallery with real `--pa-*` tokens, fonts and realistic data (light + dark). Each must make clear: what PA can do, what's going on now, threads, chat wishes — and be easy to act on.
2. Fable taste review ranks them; user picks one (or a mix).
3. Implement the pick; Fable review.

## Draft acceptance
- Home answers "what's happening / what needs me / what can I do" in one glance; every item is one click to act; simple, native to the PA look; keyboard + screen reader friendly; reduced motion respected; fast with PA backend offline (degrades quietly).

## Progress
- 2026-12-01: step 1 done — 15-version gallery (light/dark, real tokens, data from threads + all `wishes.md`) shown in the AST-5 thread; Fable ranked it. Waiting on the user's pick. Gallery: `scratchpad/home-gallery.html` of the AST-5 session.
- 2026-12-01: user widened the goal — Home should lead with "what I said I'd do (from meetings) and haven't done", per-project to-dos and timelines. First step split out: THR-5 (To-dos tab) and THR-6 (Timeline tab) next to T3 Code and Chat wishes. Home implementation waits for those; later steps: owner/due extraction in the meeting synthesis, tick-off write-back, then Home with "You said you'd do" on top (Fable's mix of #1/#2/#11).
