---
id: NAV-1
title: Main tabs Meetings + Threads, everything else under Platform
status: specced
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
- `controlPanelNav.ts`: `ControlPanelView` gains `meetings` and `threads`; nav items get optional `children`; `ControlPanelSidebar.tsx` renders a collapsible **Platform** group (Home, Insights, Chat, Upload, Dictionary, Integrations), expanded state persisted in localStorage. Default view: `meetings`.
- Hidden in this fork: Referral entry, WorkspaceSwitcher, leaderboard, plans/billing, workspace people/teamspaces settings, upgrade prompts (feature flag `PA_HIDE_CLOUD_UPSELL`, minimal hunks).
- Keyboard: Cmd+1 Meetings, Cmd+2 Threads, Cmd+3 Platform toggle; roving focus in the sidebar; visible focus rings.
