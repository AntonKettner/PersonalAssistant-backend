---
id: BRD-2
title: Own look, accessible relevant tabs, better animations
status: verified (staging 2026-11-28)
priority: P2
repo: openwhispr-pa
---
## Request
The interface still looks like OpenWhispr. It needs its own look, the relevant views must be easy to reach, and the animations need rework ("a lot of love").

## Draft acceptance
- Own visual identity (tokens, typography, color) consistent across views; reviewed for taste.
- Smooth, purposeful motion; respects reduced-motion.

## Technical spec
- New namespaced theme tokens (`--pa-*`) in `src/index.css` `@theme` + `.dark` (palette, radius, shadows, type scale); replace the Yowza brand font; audit hardcoded OpenWhispr colors in `ControlPanelSidebar.tsx` and satellite CSS (`dictation-panel.css`, `agent-window.css`, `src/styles/*`). Never define bare `--ease-*` names that hijack Tailwind v4 utilities.
- Redesigned sidebar, view headers, cards, buttons, recording card. Taste-reviewed (Fable) on screenshots.
- Motion: CSS only, durations 120/200/320 ms + easing tokens, enter-only view transitions (fade/slide 8 px), list enter, recording pulse; `prefers-reduced-motion: reduce` disables all.
- Accessibility: text contrast >= 4.5:1, focus-visible rings, ARIA labels on icon buttons, keyboard reachability.
