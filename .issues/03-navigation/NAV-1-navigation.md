---
id: NAV-1
title: Main tabs Meetings + Threads, everything else under Platform
status: verified (staging 2026-11-28)
priority: P0
repo: openwhispr-pa
---
## Request
Main tabs: **Meetings** and **Threads**. Home, Insights, Chat, Upload, Dictionary and Integrations go into an expandable **Platform** group. Tabs that are not relevant are removed; relevant ones must be easy to reach.

## Draft acceptance
- Sidebar: Meetings, Threads, Platform (expandable: Home, Insights, Chat, Upload, Dictionary, Integrations), Settings.
- Irrelevant upstream tabs (e.g. leaderboard, referrals, team/cloud upsells) hidden.
- Keyboard-accessible navigation.

## Technical spec
- `controlPanelNav.ts`: `ControlPanelView` gains `meetings`, `threads`; nav items get optional `children`; `ControlPanelSidebar.tsx` renders a collapsible **Platform** group (Home = dictation history, Insights, Chat, Upload, Dictionary, Integrations), expanded state in localStorage. Default view `meetings` (superseded by NAV-2: the app opens on Home, or the Start page chosen in Settings).
- Top-bar title lookup (`ControlPanel.tsx` ~l.1304) flattens `children`; `personal-notes` remapped per MTG-1.
- Hidden in this fork: Referral, WorkspaceSwitcher, leaderboard, plans/billing, workspace people/teamspaces, upgrade prompts (one flag, minimal hunks).
- Keyboard: Cmd+1 Meetings, Cmd+2 Threads, Cmd+3 Platform; roving focus; visible focus rings.
