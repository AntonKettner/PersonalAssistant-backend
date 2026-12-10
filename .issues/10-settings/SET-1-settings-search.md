---
id: SET-1
title: Settings are thoroughly searchable — every word on every settings page
status: in-progress (merged 968995a8b; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa
---
## Request (voice notes 2026-12-01)
"The settings are not searchable yet. They need to be searchable thoroughly with everything — every single thing in the front end, every sentence and word that is there. Very nicely searchable."

## Draft acceptance
- A search field in the Settings modal, focused with Cmd+F / Cmd+K while Settings is open.
- Matches every visible text in settings: section and group titles, labels, descriptions, help text, option/select values, button labels, placeholder text, and provider/model names — in the active locale (fall back to English terms too).
- Index derived from the same i18n keys / component tree that renders the pages, so new settings are searchable without manual registration (a test fails if a settings string is not indexed).
- Results show section → setting with the matched words highlighted; choosing one opens that section, scrolls to the setting and briefly highlights it. Fuzzy/prefix matching, ranking by title > label > description; keyboard navigation; empty state.
- Fast (<16 ms per keystroke), works offline, respects reduced motion, accessible (combobox/listbox ARIA).

## Implementation (2026-12-01, merged 968995a8b into full-t3/pa-app-rework)
- Search field at the top of the Settings sidebar (in a header above the content when the window is narrow); Cmd/Ctrl+F or K focuses it, except while a hotkey is being recorded.
- Index built from code: `scripts/lib/settingsSearchIndex.mjs` is a Vite plugin (`virtual:settings-search-index`). It reads each section's component tree and the SettingsPage blocks that section draws for translation keys (literal, plural, templated) and literal UI text, including option-list labels and placeholders. The renderer translates the keys in the UI language and also matches English terms. Model and provider names come from the model catalog.
- Results replace the content, which stays mounted and keeps its scroll position. They are grouped by section, matched words are marked, and the block heading shows underneath. Ranking: title > label > description, word-prefix > substring > typo-tolerant. Keyboard: arrows, Enter, Esc; combobox/listbox ARIA; IME-safe.
- Choosing a result opens the section, the LLM job row or API key list it is in, scrolls the text to the centre and rings it for 1.8 s (a static ring under reduced motion).
- Tests: `test/lib/settingsSearch.test.js` fails when a settings component with UI strings is not reachable from a section, or when one of its t() keys is missing from the index. `test/components/settingsSearch.test.js` covers the field, the results, the keyboard and the IME.
- Not checked in a running app (no rebuild was allowed). Still to check by hand: the scroll-and-ring after picking a result, the narrow-window layout, and model-name results, which ring the LLM row when the model picker for that row's mode is not on screen.
