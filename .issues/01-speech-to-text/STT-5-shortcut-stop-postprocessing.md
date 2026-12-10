---
id: STT-5
title: Stop dictation with shortcuts that pick an after-processing style
status: draft (open questions)
priority: P1
repo: openwhispr-pa
---
## Request (user, 2026-12-03)
Besides the normal start/stop key (e.g. Globe), Globe+1 / Globe+2 stop the dictation and run an after-processing step chosen in Settings:
1. **Chat reply** (default): a short, quick pass with a small model (e.g. Haiku) so the dictated text reads like a chat message.
2. **Text enhancement**: remove ums/ahs, repetitions and odd sentence structure.
3. **Email**: work out who the email is for, look up the style of the last few emails to that person, and write in it. Only offered when a mail connection is set up (Outlook or HUB connector).

## Open questions
- Does each of Globe+1 and Globe+2 get its own style picker in Settings (e.g. 1 = Chat reply, 2 = Email), or is there one picker shared by both?
- Does a plain stop keep today's cleanup, or skip it?
- Email: is the recipient taken from the open window (To field / window title), or from names said in the dictation?
- Model for the chat style: Haiku via the user's Anthropic key, or the cleanup scope's model?

## Notes
- Globe combos need the macOS globe listener to report digit keys while Globe is held; Windows/Linux get configurable chords.
- Existing pieces: cleanup scopes (`dictationCleanup`), Tone & Style (`toneStyle.ts`, app category), Outlook via HUB (`AST-3` mail search spec).
