---
id: THR-12
title: "Sync paused" becomes a pause icon on the edited row, then a short spinner
status: in-progress (merged app 88f07ce1f; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P2
repo: openwhispr-pa
---
## Request (voice note 2026-12-08)
"Sync paused while you edit" should sit at the top right of the edited field as just a pause icon, followed by a brief loading spinner after saving.

## Today (`full-t3/pa-app-rework`)
- `ChatWishesView.tsx` header shows `Pause` + "Sync paused while you edit" / "Merge held back while you edit" as a text line while an edit session is live.

## Draft acceptance
- While a row is being edited: a small pause icon at the row's/card's top-right corner (tooltip: the full "paused" text, or "merge held back" while a merge waits). No header text.
- After a save: the icon turns into a spinner until the write and re-read finish, shown at least ~600 ms, then disappears.
- Same in Wishes and To-dos, checklist and board. Screen readers still get the paused/saving state (`role="status"` or labelled icon).
- Needs the edit session to expose which row key is saving (`useEditSession` knows `built.key`).
