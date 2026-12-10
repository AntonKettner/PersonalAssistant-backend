---
id: THR-15
title: Lists as one editable sheet with custom status list markers (editor choice)
status: in-progress (first sheet slice merged app e061e6c37; CodeMirror sheet on branch full-t3/thr-15-codemirror, council/conservative merge in progress)
priority: P1
repo: openwhispr-pa + PersonalAssistant
---
## Request (voice note 2026-12-08)
Replace the current editing with a proper editor, ideally the whole list as one editable sheet. Status items behave exactly like list items with their own markers: to do, partly done, done. Proposed typing: `- ` for to do, `> ` (or `/ `) for partly done, `// ` for done, each turning into its icon. Thread links and derived info like "overdue since …" must still show.

## Constraints found
- `> ` is Markdown's blockquote and `//`/`/` are plain text, so they would clash with or diverge from standard Markdown. Established alternative: Obsidian-style task markers `- [ ]` to do, `- [/]` partly done, `- [x]` done (GFM-compatible, render as lists anywhere). Typing shortcuts can still be `> `, `/ `, `// ` if wanted, as input rules only.
- The files hold PA markers at line ends (`<!-- pa id=… -->`) and are co-written by the background merge. A full re-serializing WYSIWYG editor (MDXEditor, Lexical, Milkdown, Plate) can reformat other lines and drop or move HTML comments; any choice must round-trip untouched lines byte-for-byte and keep markers hidden but intact.
- Thread links, meeting links, T/M badges and "overdue since" are derived, not text; they need non-editable inline widgets.
- Saving: today edits are per item with revision checks (`wishesEdit.ts`, `todosEdit.ts`). A sheet editor should send line-level diffs as those item edits (or a new whole-file write guarded by revision + the edit session) so merges can't be lost.
- Storage of statuses (emoji ⬜🟡✅ today vs. `[ ]`/`[/]`/`[x]`) is a backend decision; the editor can map either way.

## Options to decide between
1. CodeMirror 6 live preview (Obsidian-style) — recommended for fidelity and speed.
2. MDXEditor (Lexical) — what NMC uses.
3. Lexical directly.
4. Milkdown (ProseMirror + remark).
5. Plate (Slate, shadcn-styled).

## Draft acceptance
- Status icons (2026-12-08 follow-up): clicking a marker icon cycles To do → Partly done → Done → To do by rewriting the marker text (`[ ]` → `[/]` → `[x]`); no dropdown. Note line behaviour as in THR-11.
- Chips (2026-12-08 follow-up): links that exist as text are shown as chips with a hover ✎ (popover editing title/link, writes the text back) and × (remove); Backspace deletes a chip as one piece; the cursor's line shows raw Markdown. Derived chips (overdue, meeting/thread origin) edit what they come from (e.g. the due phrase via a date picker). PA id tags stay hidden and undeletable.
- Spike: the chosen editor opens a real wishes.md, edits one line, and the diff touches only that line (markers intact); custom markers render as the status glyphs; source links/overdue chips render as widgets.
- Then replace THR-10's per-row editor with the sheet in checklist view; board keeps cards.
