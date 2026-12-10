---
id: THR-10
title: Edit wishes and to-dos in place — looks the same while editing
status: in-progress (merged app e061e6c37; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P0
repo: openwhispr-pa
---
## Request (voice note 2026-12-08)
Editing the lists is the main stress point. In the board the card's content shifts inward on edit, the status can only be changed by clicking the glyph and picking from a dropdown. A row should look exactly the same while editing as after. Suggested: the MDXEditor fields used for the report fields in the NMC repo.

## Today (`full-t3/pa-app-rework`)
- `WishEditor.tsx`: edit mode swaps the row for a status dropdown button + a bordered `<textarea>` + a trash button, so text moves and raw Markdown shows. Multi-line wishes can't be edited at all.
- `TodosView.tsx` `TodoEditor`: same textarea + trash pattern.
- `ChatWishesBoard.tsx`: cards render the same `WishEditor`, so the card layout changes on click.

## Bugs reported (voice note 2026-12-08)
- Clicking into a wish always puts the caret at the end: `WishEditor.tsx` (and `TodoEditor`) call `setSelectionRange(end, end)` on mount. The caret must land where the user clicked.
- Sub-points of a wish can't be edited: the editor only edits the first line; `detailMd` sub-bullets have no editor, and a wish whose text spans lines renders read-only. Example: sub-point "test dictation in local / preview all" under "test Soniox dictation fixes on a real tablet" (project on the HubOms machine).
- The editor choice and a whole-sheet editor are tracked in THR-15; fixing these bugs must not wait for it.

## Draft acceptance
- Clicking a wish or to-do text makes it editable in place, WYSIWYG: same font, size, line height, padding and position; bold, code and links stay rendered. Enter saves, Escape cancels, leaving the row saves.
- No controls appear or move on edit. Delete moves to the row's right-click menu (with the status choices), keyboard-reachable via Shift+F10.
- Same editor in checklist rows and board cards, in Wishes and To-dos.
- Saving unchanged text writes nothing (round-trip must not add escapes like `\_`).

## Editor choice
- NMC uses `@mdxeditor/editor` (Lexical) in `components/mdx-stream-editor.tsx`.
- This app already ships Tiptap 3 + `tiptap-markdown` for notes (`src/components/ui/RichTextEditor*.tsx`). A one-paragraph Tiptap field (inline marks only) gives the same WYSIWYG result without adding Lexical. Recommended unless MDXEditor-specific behaviour is wanted.
- Needs a minimal text serializer: prosemirror-markdown escapes `_`, `*`, `[` etc. by default.
