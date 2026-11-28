---
id: MTG-6
title: "Short automatic meeting titles with an AI marker"
status: verified (staging 2026-11-28)
priority: P1
repo: openwhispr-pa
---
## Request
Recorded meetings get a very short, concise title and a short timestamp, chosen automatically (for example "Weekly New Media Company"). An AI symbol marks the title until the user edits it.

## Acceptance
- A new meeting note starts as "Untitled meeting". Once the first section is transcribed (sections mode) or at stop (live mode), the app generates a title of 2–5 words in the transcript's language, with no date, quotes or trailing punctuation.
- The title is regenerated at most once more, at finalization, and only while it is still AI-owned. A title the user edited is never overwritten.
- The note list and header show a small AI icon (accessible label "Title chosen by AI") next to AI-owned titles. Editing the title removes the icon for good.
- The timestamp is short: "14:05" today, "Mon 14:05" within the week, "28 Nov" otherwise (locale-aware).
- If no language model is configured or generation fails, the note stays "Untitled meeting" and nothing breaks.

## Technical spec
- Reuse `src/utils/generateTitle.ts` (already used by uploads) with a meeting prompt: "2–5 words, a noun phrase naming the meeting's subject or recurring series, no date". Input is the first ~3,000 characters of the published transcript.
- Store the provenance as a note column `title_source TEXT` ('ai' | 'user' | NULL for legacy), added by an idempotent migration. User edits through the existing title-update path set 'user'. PA only reads `title`.
- Trigger points:
  - first `meeting_sections` row reaching `done` (engine section-updated event in the renderer);
  - live-mode stop after the transcript is saved;
  - finalization, if still 'ai'.
  The renderer is single-flight per note.
- Tests: provenance transitions (ai -> user, never back), prompt output normalization (strip quotes/punctuation, cap words), formatting of short timestamps.
