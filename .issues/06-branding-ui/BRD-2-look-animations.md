---
id: BRD-2
title: Own look, accessible relevant tabs, better animations
status: specced
priority: P2
repo: openwhispr-pa
---
## Request
The interface still looks like OpenWhispr. It needs its own look, the relevant views must be easy to reach, and the animations need rework ("a lot of love").

## Draft acceptance
- Own visual identity (tokens, typography, color) consistent across views; reviewed for taste.
- Smooth, purposeful motion; respects reduced-motion.

## Technical spec
- New theme tokens in `src/index.css` `@theme` + `.dark` (palette, radius, shadows, typography scale) applied app-wide; sidebar, view headers, cards, buttons and the recording card redesigned in the new identity. Taste-reviewed (Fable) with screenshots.
- Motion: a small CSS motion system (durations 120/200/320 ms, standard easing tokens), view transitions (fade/slide 8 px), list item enter, recording pulse, star bubble typing; every animation under `prefers-reduced-motion: reduce` falls back to none. No new animation dependency.
- Accessibility: contrast >= 4.5:1 for text, focus-visible rings, ARIA labels on icon buttons, keyboard reachability of Meetings, Threads and Platform items.
