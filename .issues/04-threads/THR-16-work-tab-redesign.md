# THR-16: Work tab redesign (Wishes, To-dos, Board, Activity)

Status: in progress · Priority: P1 · Change: both (mostly app UI)

Reference mockup: [THR-16-work-tab-mockup.html](THR-16-work-tab-mockup.html), open it in a browser, wide and narrow. Its behaviour is the spec; the points below are what it shows plus the owner's last changes, which the mockup does not have yet.

## Keep as is

- Tab pill (Threads · Wishes · To-dos · Activity), left project list, Threads/Meetings toggles, Checklist/Board switch, the to do / partly done / done share bar with its filter labels.

## Header

- No project name in the list header. Threads and Meetings toggles sit top left; Checklist/Board on the right. Same on Wishes, To-dos and Activity.
- The "Updated … · next merge …" line is gone; list status is the round-arrows icon in the top bar (amber dot = messages waiting; click: updated, not merged yet, next merge, Merge now, Open file).
- "Projects" label above the project list.
- Cmd+click selects several projects (existing behaviour must keep working).
- No quick look (In progress / Needs you) here; that moves to the Assistant view later.

## Checklist

- Section headers larger than items (15px semibold vs 14px), one hairline between sections, none between items.
- Notes folded under a chevron left of the status icon; no "Show …" text anywhere.
- Status click cycles to do → partly → done. A row that no longer matches the filter stays in place with a ring that runs down (~2.5 s, paused while hovered), then folds away. Partly done opens an empty note line after a moment; left empty it disappears.
- Text editable in place: Enter new item, Shift+Enter note, arrows move between rows, Backspace on empty removes.

## Details and actions per item

- Two switches at the right of the legend line: info (details) and wrench (actions), both on by default. Hovering a switch shows two chevrons at its sides (inward = will fold, outward = will unfold). On, the switch grows to the width of its column.
- On: every row shows its strip. Wide window: a column at the row's end. Narrow: the strip lies over the end of the text (that is intended). While typing in a row its strips fold away.
- Off: one small icon per group per row; click opens a menu downward with labelled entries.
- Details: source (thread = chip icon, meeting = people icon; click opens it), AI-added sparkle, waiting-on person, linked items (link icon + count). Tooltips centred above.
- Actions = Home's to-do actions, same order: snooze (+ duration menu), Let PA draft this (PA icon, not a pen), with typed instructions, dictated; Start a thread, typed, dictated. Typed/dictated open a small field under the item. Status text ("Starting thread…", "Thread started" clickable) shows as quiet text before the icons, like the due date.
- Clear gap between the details group and the actions group.

## Linking wishes and to-dos

- Link icon on every wish and to-do (dimmed when nothing is linked, count when linked). Hover lists linked items with status.
- Click opens the link panel already in its large form: linked items (title jumps to it, × unlinks), search field, list of linkable items filtered by typing. Linking and unlinking keep the panel open. Works from both sides.
- Fixes the installed app's invisible "link to-dos" button.

## Board

- Cards: two small icons (info, wrench) with menus; switches hidden. Cards slide to their new column by the same delay rule.

## Activity

- Grouped by source with a hairline between groups; undo per row and per group on hover; clicking an entry jumps to the item.

## Out of scope here

- Page load speed (owner: review with Gemini Neon later).
