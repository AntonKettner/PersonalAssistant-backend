---
id: NAV-2
title: App always starts on Home; nothing reads "Personal Assistant" where Home is meant
status: in-progress (merged 32d05ffab; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P0
repo: openwhispr-pa
---
## Request (voice notes 2026-12-01)
"The application should always start on the home. How did it become Personal Assistant again? It should be Home." The installed build (2026-12-01 23:00, `full-t3/pa-app-rework` b30b33de9) still shows "Personal Assistant".

## Findings
- Sidebar top tab already reads Home (`557ad57a0`, 2026-11-30).
- The window title row still reads "Personal Assistant": `src/components/ControlPanel.tsx` ~1211 `ControlPanelTopBar title={t("sidebar.appName")}`, introduced by `776171224` ("top bar always reads Personal Assistant"); `557ad57a0` didn't touch it.
- Start view is Meetings: `src/lib/controlPanelView.ts:7` `DEFAULT_CONTROL_PANEL_VIEW = "meetings"` (from NAV-1). NAV-1's "Default view `meetings`" is superseded by this issue.

## Draft acceptance
- Every launch (and every new control-panel window) opens on the chosen start page, default Home.
- Settings has a "Start page" choice (Home, Meetings, Threads, … any top-level view); persisted, searchable (SET-1), invalid/removed views fall back to Home. (Voice note addendum 2026-12-01.)
- The title row names the current view (Home on Home), never "Personal Assistant" in place of Home; no other UI string uses the app name where "Home" is meant (audit `sidebar.appName` / `openHome` usages, all locales).
- Tests updated (`test/components/controlPanelSidebarNav.test.js` etc.); NAV-1 spec note updated.

## Implementation (2026-12-01, `feature/start-on-home` d7bfaa638, merged into `full-t3/pa-app-rework` as 32d05ffab)
- Start view: `DEFAULT_CONTROL_PANEL_VIEW = "home"`; ControlPanel's nav reducer starts on the saved start page (`useSettingsStore.getState().startPage`), so every launch and every new control-panel window opens there. The policy fallback also lands on Home.
- Setting: Settings → Startup → **Start page** (Home, Meetings, Threads, Insights, Dictations), localStorage `startPage`; `resolveStartPage` turns an unset, removed or mistyped value into Home. Label and description are i18n keys `settingsPage.general.startup.startPage` / `startPageDescription` in all 11 locales (for SET-1 search); the select carries the label as `aria-label`.
- Title row: `ControlPanelTopBar` gets `t(controlPanelViewTitleKey(activeView))`, so it names the view (Home on Home). Note: since `f5a89fa91` the visible title row shows the PA logo and the heading text is screen-reader only, so a visible "Personal Assistant" in the installed build may come from an older build than b30b33de9; the window's document title (`index.html` `<title>`) stays the app name, which is correct for the Dock/Window menu.
- Audit: `sidebar.appName` was the only place the app name stood for Home; the key is removed from all locales. No `openHome` usages exist. Kept on purpose: `globalSearch.sections.assistant` and `insightsPage…kinds.assistant` ("Personal Assistant") name the assistant's conversations/usage, not the Home view; every other "Personal Assistant" string names the app.
- Proof: `tsc --noEmit` clean, eslint/prettier clean on changed files, `test/lib/controlPanelView.test.js` (new: Home default, title keys, start page fallback), sidebar nav, meeting navigation (AssistantHome stubbed now that it mounts by default) and translation coverage pass. Full suite: only `fieldDirectionPolicy.test.js` fails, pre-existing from the base (`insights/TimeRangeControl.tsx`). Sol review: 2 rounds, approved. Not yet seen in an installed build.
