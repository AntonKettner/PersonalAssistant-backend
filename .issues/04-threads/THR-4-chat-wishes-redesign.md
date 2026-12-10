---
id: THR-4
title: Chat wishes tab redesign — 15 simple, integrated design versions to choose from
status: done
priority: P2
repo: openwhispr-pa
---
## Request (voice note 2026-12-01)
"The chat wishes tab is not really that nice yet. Suggest 15 different versions of this. Focus on simplicity and style integration into the rest of the Personal Assistant."

## Pointers
- `src/components/threads/ChatWishesView.tsx`, `chatWishesLogic.ts`, `src/types/chatWishes.ts`, tab in `ThreadsView.tsx`; data via `src/helpers/paThreadsIpc.js` (backend `chatWishes.ts`: wishes ✅ done / 🟡 partly / ⬜ open per T3 project).
- PA design tokens `--pa-*` (`src/index.css`), sidebar/cards/headers from BRD-2.

## Process
1. 15 distinct versions (layout, density, grouping, status display, filtering) as a static gallery using real PA tokens, fonts and sample data from the real wishes files; light + dark. All simple — no new visual language.
2. Fable taste review ranks them; user picks one (or a mix).
3. Implement the pick; Fable review on the result.

## Draft acceptance
- Chosen design implemented; looks native next to Meetings/Threads/Insights; keyboard + screen reader friendly; reduced motion respected.

## Progress
- 2026-12-01: gallery of 15 versions (static HTML, real tokens + real wishes data); Fable ranked 03/02/07.
- User's pick (voice note): project selector on the left (v4), the slim share bar with only the small counts, Checklist (v4) and Board (v6) as switchable views, editable wishes that pause sync while editing, a visible syncing indicator, a collapsible project list you can reorder and extend with folders.

## Done (2026-12-02)
- App `feature/chat-wishes-redesign` (2 commits) merged into `full-t3/pa-app-rework` as `c95abe5c0`; full history kept locally as `full-t3/chat-wishes-redesign`.
- Backend `feature/chat-wishes-editing` (2 commits) merged into `full-t3/pa-app-rework` as `f0680c9d`; full history as `full-t3/chat-wishes-editing`.
- Views: Checklist (status circles) and Board (Open / Partly / Done; Done hidden until its filter is on). The view choice is remembered.
- Editing: status menu, one-line text, two-step delete, Add wish, drag between board columns. Edits name the list revision and are refused when the file changed. Each editor holds its own session (begin / touch on input / end, 5 idle minutes); merges wait while any session is live and run as soon as the last one ends; new chat messages keep queueing in cache.md.
- Sync: "Syncing…" for the shown project's merge, a spinner in the sidebar header while chats are read or merged, faster polling while syncing.
- Projects: collapse to initials, reorder by drag or Alt+Up/Down (saved locally), add a folder (stored by real path, kept when T3 can't be read), remove an added one.
- Reviews: Sol round 1 (10 findings incl. 3 blockers, all fixed), Opus rounds 2 and 3 (fixed), Fable taste review and convergence checks.
- Not done (decided): the copy still mixes "merge" and "sync" (Fable suggested "sync" throughout). No app rebuild or install.
- Pre-existing, not from this change: `test/components/fieldDirectionPolicy.test.js` fails on `insights/TimeRangeControl.tsx`.
