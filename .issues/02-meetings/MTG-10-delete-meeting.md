---
id: MTG-10
title: Delete a meeting — trash button next to Share and right-click in the list, with confirmation
status: in-progress (merged app 1ce31528d; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P1
repo: openwhispr-pa
---
## Request (voice note 2026-12-01)
"Nowhere is a button to delete a meeting. It should be at the top right, next to Share, with a simplistically styled trash icon, and you need to confirm. Also when right-clicking on a meeting in the left tab."

## Pointers
- Meeting view header (Share button) in `src/components/notes/NoteEditor.tsx` / `src/components/meetings/`; meetings list on the left (`src/components/meetings/`).
- Existing delete plumbing to reuse: `onDelete`/`onDeleteNote` in `notes/MeetingTranscriptChat.tsx`, discarded/soft-delete (`useShowDiscarded`), meeting audio cleanup (retry audio "erased with every delete verdict", spools in `userData/meeting-audio/`).

## Draft acceptance
- Trash icon button (plain outline icon, same size/style as Share, tooltip + aria-label "Delete meeting") right of Share in the meeting header.
- Right-click (and the ⋯ menu if one exists) on a meeting in the left list: "Delete meeting…".
- Both open the same confirm dialog naming the meeting; destructive button; Enter/Esc work. Undo toast if the delete is soft (reuse existing discarded/trash behavior).
- Deleting a recording/draining meeting is blocked (or stops first) with a clear message; deletes the meeting's audio files; PA-filed copies in project repos (`.meetings/openwhispr-<id>.md`) are left alone and the dialog says so.
- After delete, selection moves to the neighbor meeting; list and Home update.
- Tests for the menu item, the dialog and the delete path.

## Implementation (2026-12-02, app merge 1ce31528d into full-t3/pa-app-rework; not pushed, not built)
- Trash button right of Share (red on hover, "Delete meeting" tooltip/aria-label) and right-click on a Meetings-list row → "Delete meeting…" (menu opens at the pointer; the keyboard menu key works too). Both open one confirm dialog (`meetings/DeleteMeetingDialog.tsx`) that names the meeting and says copies filed in project folders are kept. Esc cancels; Cancel holds focus, so Enter never deletes by default (the app's rule for destructive dialogs).
- Blocked, with the reason shown, while the meeting records or is still being transcribed. That includes a session still draining after another meeting started (main's engine-writer check, asked again at confirm).
- Uses the notes tree's delete permission (note ACL + space rules) for the button, the menu and the confirm step, then reuses the existing note delete (`deleteNote`). Selection moves to the next meeting in the visible list, unless the user opened another one meanwhile.
- Meeting audio is erased once the delete is final: `deleteNoteInternal` and the cloud-acknowledged hard delete now run the engine's `reconcilePlayback`. A delete the cloud may still deny only hides the audio, as before.
- No undo toast: there is no restore path for a user delete. A delete the cloud denies comes back, and the Meetings list now picks it up (`note-synced`).
- Tests: `test/components/deleteMeeting.test.js`, `test/helpers/deleteNoteMeetingAudio.test.js`.
- To verify in an installed build: the trash button, right-click, the blocked message while recording, the audio files gone from `userData/meeting-audio/`, and `.meetings/openwhispr-<id>.md` untouched.
