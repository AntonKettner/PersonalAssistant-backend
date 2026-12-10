---
id: THR-7
title: Project list — right-click menu instead of the "…" button
status: in-progress (merged app 88f07ce1f; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa
---
## Request (voice note 2026-12-08)
"Move under…" hidden behind a three-dots button is odd. Remove the three dots; right-clicking a project offers what can be done with it.

## Today (`full-t3/pa-app-rework`)
- `src/components/threads/ChatWishesSidebar.tsx`: `MoveUnderMenu` is a hover-only `MoreHorizontal` button holding only "Move under…" (top level + valid parents). A separate hover `X` removes hand-added projects.

## Draft acceptance
- No "…" and no hover `X` on project rows.
- Right-click (and Shift+F10 / the context-menu key on a focused row) opens a menu at the pointer: **Move under ▸** (Top level, then valid parents indented by depth, current parent checked), **Remove from list** (hand-added projects only).
- Same menu in Wishes, To-dos and Activity, since they share the sidebar.
- Drag-to-nest and Alt+Up/Down keep working.

## Notes
- `@radix-ui/react-context-menu` is not installed; either add it or open the existing `DropdownMenu` at the pointer (zero-size fixed trigger). Menu items are portaled, so the row's click handler must ignore clicks from inside the menu.
