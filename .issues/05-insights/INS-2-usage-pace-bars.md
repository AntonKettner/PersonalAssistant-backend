---
id: INS-2
title: Claude / Codex / Gemini usage shows remaining quota against elapsed window time (T3 Code style)
status: in-progress (merged 267b9ea22; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa
---
## Request (voice note 2026-12-01)
"In the Claude, Codex and Gemini visualizations of the usage, visualize like in the T3 Code application the remaining usage relative to the time that has passed. See limits in the T3 Code open source repo — it looks really good there."

## Pointers
- App: `src/components/insights/LlmInsights.tsx`, `InsightsDashboard.tsx`, `InsightsPage.tsx`; data via `src/helpers/paThreadsIpc.js` (windows like `five_hour`, `seven_day`, Codex `300min`/`10080min`, Gemini plan limits).
- Reference: T3 Code (MIT, github.com/pingdotgg/t3code) — its rate-limit / usage limits UI. Port only the visual idea and small pure helpers with the MIT notice; no names, logos or trade dress (README license rules).

## Draft acceptance
- Per provider and per window (5 h, weekly, model-specific): a bar of remaining (or used) quota plus a marker for the share of the window that has elapsed, so "ahead/behind pace" reads at a glance; reset time ("resets in 2 h 14 m").
- Pace state colors (on pace / ahead of pace / about to run out) with text, not color alone; tooltips with exact numbers.
- Unknown/unreadable windows (e.g. Gemini quota unknown, stale data) show an explicit state with "as of" time, never a fake 0 %.
- Live refresh while visible; light + dark; reduced motion; Fable taste review against the T3 Code reference.

## Implementation (2026-12-01, merged 267b9ea22 into full-t3/pa-app-rework)
- `src/components/insights/usagePace.ts` (pure, MIT notice): remaining %, elapsed share, even-pace mark, run-out estimate at the average rate so far, pace state (`under` "Headroom", `on`, `ahead` "Over pace", `out` "Running out" = ≤ 15 % left and runs out before reset, `empty` "Used up"), stale after 5 min.
- `UsageLimitWindows.tsx`: per window a remaining-quota bar in the provider color with a tick at the even-pace point (slot cut from the bar, as in T3 Code), "% left", pace in words (warning icon only for running out / used up), "resets in 2h 15m"; tooltip with exact figures (left, % at even pace, run-out estimate, reset time). Windows without a clock (monthly spend) get no mark; a window whose reset passed since the reading shows a dashed placeholder, never a fake 0 %; stale or failed providers show "last checked HH:MM" and the failure reason (CLI not found / plan reports no limits / couldn't read).
- Live: the Limits view ticks every 30 s and re-reads limits every 60 s while the window is visible (backend caches 60 s). Light + dark checked in a Vite harness; transitions are `motion-safe` only. Fable taste review applied (bar proportions, "Over pace" wording, shorter tooltip, no dimming of stale rows, used-up state, German column width).
- Verified with typecheck, eslint, prettier, `test/components/usagePace.test.js` + insights and translation-coverage tests. Not yet seen in an installed build.
