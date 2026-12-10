---
id: THR-11
title: Three wish statuses (to do, partly done, done) with a note on what was done
status: in-progress (merged app e061e6c37, backend 08614270 + acbe64b3; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa + PersonalAssistant
---
## Request (voice note 2026-12-08)
Reopened isn't needed, leaving three statuses: to do, partly done, done. Choosing partly done opens an extra field for what is done; done also gets a field for what was done and how. Is there a good library for this, or does it need to be custom?

## Today
- Statuses ⬜ open, 🟡 partly, ✅ done, 🔁 reopened (`wishesEdit.ts` `MARKERS`, app `WISH_STATUSES`). Reopened has its own filter segment and dashed glyph.
- No note field; details only come from extraction as sub-bullets (`detailMd`).

## Draft acceptance
- UI offers only To do / Partly done / Done. Existing 🔁 wishes show and count as To do; status bar, filters and board columns have three entries.
- Clicking the status glyph (checklist, board and the THR-15 sheet; no edit mode needed) cycles To do → Partly done → Done → To do. No dropdown or popover (decided 2026-12-08). Status is also typed via the markers in THR-15.
- Landing on Partly done or Done opens an inline note line under the wish ("What's done so far?" / "What was done, and how?"), prefilled if a note exists, cursor in it; Enter or leaving saves, an empty note removes the line. Cycling past quickly doesn't open it (e.g. short debounce, or only once the glyph loses hover).
- The note shows under the wish in muted text and edits in place like any other line.
- To-dos keep their done checkbox (open question: do to-dos also need partly done + note?).

## Backend
- Store the note as a child sub-bullet `- Note: …` of the wish; parse it into `note` and keep it out of `detailMd` (like `Change:` / `Council:` in `reviewOf`).
- `set` edit gets `note?: string | null` (insert / replace / remove the sub-bullet; combinable with `status`/`text`); zod schema in `server.ts` and the app's `wishEditBody` in `src/helpers/paThreadsIpc.js` pass it through.
- Optional: extraction stops emitting `reopened` (map to `open`).

## Library
- No dedicated library needed: the glyph is a button that cycles the status; the note line reuses the THR-10 / THR-15 inline editor.
