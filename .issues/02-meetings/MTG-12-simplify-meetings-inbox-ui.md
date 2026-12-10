---
id: MTG-12
title: Simplify Meetings Inbox card UI (clear Keep action, less clutter, loading state)
status: in-progress (merged app 83679e56c; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa
---
## Request (voice note 2026-12-07)
"Also, there needs to be an option to just keep it without merging it into anything. Or is there, by just pressing Keep? Then it's just the UI is then a little bad. Like, overcomplicated."

## Context
- In `src/components/meetings/MeetingsInbox.tsx`, a `review_new_project` card currently stacks:
  1. Candidate `Merge into <project>` buttons right at the top (making them the most prominent, easiest-to-misclick action),
  2. A `Choose a project` dropdown + `Merge` button, and
  3. A tiny ghost `Keep` button at the bottom with no indication of *what* it keeps.
- Clicking a merge button immediately starts a ~30s synthesis/move with no confirmation and no visible spinner or progress text — it only silently dims all buttons (`busy = true`), making accidental clicks look like nothing happened until the meeting vanishes into the wrong repo.

## Draft acceptance
- On `review_new_project` cards, make keeping the meeting in its new project a clear, unambiguous action (e.g. `"Keep in <project>"`) rather than a bare ghost `"Keep"` link at the bottom.
- Simplify the merge controls so the card isn't cluttered with both candidate buttons and a full dropdown + Merge button simultaneously, and reduce accidental destructive merges.
- Show an explicit in-progress indicator (spinner + status text like `"Merging into <project>…"` / `"Filing…"`) while an inbox action is running.
- Preserve existing keyboard accessibility and i18n keys.
