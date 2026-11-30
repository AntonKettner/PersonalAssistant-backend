---
id: CONCEPT-1
status: verified (staging 2026-11-29)
priority: P0
repo: openwhispr-pa, PersonalAssistant
---

# Personal Assistant — product concept (v2, 2026-11-29)

Source: user voice notes of 2026-11-29 (confusing notes / meetings / threads / chat split, scattered "New" buttons, tab order, OpenWhispr-shaped settings, meeting layout, input bar, assistant placement, no paid plan).

## 1. Principles

1. **Four places, one job each.** Every object lives in exactly one place, and each place has exactly one primary "New" action.
2. **Capture here, work in T3 Code.** Personal Assistant captures (meetings, dictation), remembers (search across everything) and answers. Anything that does work in repos or tools, or runs long, becomes a T3 Code thread.
3. **You always see which model did what.** Every AI output carries a small chip (`Haiku · 1.8 s`); Settings has one table of feature → model; Insights lists every call.
4. **Nothing is paywalled; nothing depends on OpenWhispr's cloud.** Upstream paid gates, upgrade prompts, referral, cloud backup and team spaces are removed or hidden.
5. **One input bar everywhere.** The same text-and-speech bar (`text-and-speech-input`) is used in the Assistant, in meetings and in the floating assistant panel; only its target changes.

## 2. The four places

| Place | What lives there | Primary action | Runs on |
| --- | --- | --- | --- |
| **Personal Assistant** (Home, the logo) | Conversations with your assistant, today at a glance | Ask (type or speak) | Fast/Full subscription models, T3 Code for delegated work |
| **Meetings** | Recordings: transcript, your timestamped notes, summary | Record (▾ include past minutes, upload audio) | STT provider (Soniox), Fast for titles, Full for summary and speaker names |
| **Threads** | T3 Code threads (agents doing work) | New thread (▾ upload audio) | Whatever model the thread uses in T3 Code |
| **Dictation** | Text you speak into any app; no document | Dictation hotkey | Dictation STT provider (+ optional Fast cleanup) |

The old "Notes" and "Assistant chat" disappear as separate kinds of things. Existing personal notes stay readable and editable under Meetings → filter "All notes"; there is no "New note" anymore.

## 3. Personal Assistant (Home)

**Purpose:** talk to everything you have captured, and hand off work.

**Layout**
- **Today strip** (top): the next calendar events (with "Record" / "Brief me"), the meeting recording now, threads waiting for your input, the last few dictations.
- **Conversation** (middle): the current assistant session. Answers stream; each carries its model chip; delegated work appears as a thread card (status, project, "Open").
- **Input bar** (bottom): text-and-speech bar, variant `chat`. Enter sends; the mic streams words at the caret.
- **History** (left of the conversation, collapsible): past assistant sessions.

**Ways to start it**
1. Click the logo or use ⌘1.
2. **Assistant hotkey** (separate from dictation): opens a small floating panel over any app with the mic already listening, like Spotlight. Answers are spoken if you spoke.
3. **Dictation prefix:** a dictation that starts with "Assistant, …" is routed to the assistant instead of being typed.
4. Later (optional slice): an on-device wake word ("Hey Assistant").

**Three answer lanes** (the assistant picks; you can force one with a chip)
| Lane | For | Model | Target latency | Where it is kept |
| --- | --- | --- | --- | --- |
| Quick | Look-ups and one-liners ("When is my next call?", "What did we decide on pricing in the weekly?") | Fast (Haiku) | < 3 s, spoken if asked by voice | Assistant history |
| Full | Composing across sources ("Brief me for the 14:00", "Draft the follow-up mail from today's meeting") | Full (Opus 5.5) | streams | Assistant history |
| Delegate | Work in repos/tools, anything long or agentic | T3 Code thread | returns at once with a thread card | T3 Code (project chosen by routing rules, or asked) |

**What the assistant can see** (read-only by default): meetings (transcripts, notes, summaries, attendees), dictation history, thread list and status, calendar, the folder/repo routing table.
**What it can do** (asks first): start or stop a recording, create a thread or send to the voice-target thread, rename speakers, move a meeting to a folder.

**History decision (recommended):** Quick and Full sessions are stored by Personal Assistant and listed in its History; delegated work is a normal T3 Code thread and is linked from the session. Alternative: every assistant session is itself a T3 thread in a "Personal Assistant" project (one history, but every quick question pays T3's start-up cost and lands among work threads).

## 4. Meetings

**List** (left): grouped by day, AI-title mark, recording/transcribing state, filter Meetings / All notes, search.

**Meeting view**
- **Top bar:** title (AI mark until edited) · date, time, duration · attendee chips (from calendar or the call window; click to rename or add) · destination picker (folder, or PA repo routing) · status (recording / transcribing / done).
- **Body, two resizable columns:**
  - **Transcript** (left): one bubble per segment, speaker name above in a stable color (click to rename everywhere), time in the bubble's corner, live text in grey italics, a divider per section with its start time and a play button. **Your notes appear inline** at their moment as note cards.
  - **Summary** (right): tabs Summary · Action items · Speakers. Generated by Full after the meeting (intermediate summaries during long meetings); regenerate and template picker in the panel header.
- **Input bar** (bottom, variant `notes`): typing or speaking adds a **timestamped note** (during recording: the live time; afterwards: the playback position, or the end). Toggle **Ask** turns the bar into an assistant question about this meeting; the answer opens in a side sheet, or as a thread card if it is delegated.
- **Removed:** the Notes / Transcript / Enhanced switch, the floating chat, the action picker, the "New note" split button.

**After a meeting, automatically:** title (Fast), summary (Full), speaker-name suggestions (Full, from attendees and how people address each other; shown as chips you confirm), routing to the destination when PA ingest is on.

## 5. Threads

The local T3 Code embedded (done, no login), the slim strip on top (voice target, last command, history, "Open in T3 Code app"). **New thread ▾ Upload audio:** transcribe a file and start a thread with the transcript.

## 6. Navigation

```
✳ Personal Assistant        → the Assistant (Home)
  Meetings
  Threads
  Platform ▾
    Insights                → usage, AI activity (which model did what)
    Dictations              → dictation history
  ───────
  Settings
  Support
```
- The recording pill stays in the top bar on every page.
- **Removed:** Upload (lives in Meetings and Threads), Chat, Referral, the global "New note / New assistant chat" button, Home inside the group.
- ⌘K command palette: Ask, New meeting, New thread, Search everything.

## 7. Settings (replaces the OpenWhispr structure)

Eight sections in three unlabelled groups (a divider between them), as built in Settings v2 (`src/lib/settingsNav.ts`). Old deep links (`integrations`, `apiKeys`, `dictionary`, `t3`, …) land on the matching block.

| Group | Section | Contents |
| --- | --- | --- |
| Setup | **General** | Profile, appearance, app language, start at login, notifications, hotkeys (dictation, assistant, translation, PA Command, meeting) |
| Setup | **Connections** | Subscriptions (Claude, ChatGPT sign-in), calendars (Microsoft and Google by browser sign-in, Apple Calendar), Soniox key and other API keys (stored once, shared), connectors & skills, chat system prompt |
| Setup | **LLM** | Roles **Fast** and **Full**; one table *job → engine* (subscription role, cloud API with your key, or local); local models. Features are switched on or off where they live, not here |
| Work | **Speech & dictation** | Dictation provider, dictation language, microphone, sounds, clipboard, floating icon, cleanup, tone & style, translation, **Dictionary** (auto-learn) |
| Work | **Meetings** | Meeting microphone (dual mic), hotkey layout, detection (apps, mic, calendar, prompts, auto stop), meeting transcription provider |
| Work | **Assistant** | Spoken answers (Clever / Always / Never, voice, rate, camera, wake word), T3 Code threads, automations (chat wishes), PA Command socket |
| Data | **Privacy & data** | Privacy, audio and data retention, usage history, note files, Granola import, data management |
| Data | **System** | Permissions, PA backend, updates, Wayland paste, developer, about |

## 8. Meeting detection v2

**Signals**
1. **The meeting app itself holds the mic** (per-process input attribution, macOS 14.4+), not "some app" and not "Teams is open".
2. **A call window exists** (window titles of Teams, Zoom, Webex, and browser tabs for Teams web / Meet), read locally via Accessibility.
3. **A calendar event overlaps now** (± 10 min), from Apple Calendar.
4. System audio carries speech.

**Rules**
- Prompt to record when (1) lasts ≥ 5 s, or (2) and (3) coincide. Optional per-calendar auto-record ("always record events with a Teams link").
- Prefill the title from the event (else the window title) and attendees from the event.
- Ignore Personal Assistant's own mic, dictation, and apps on an ignore list.
- **Auto stop** when the meeting app releases the mic for 60 s or the call window closes; a toast offers "Keep recording".

## 9. Speakers and names (folds in MTG-7)

Mic diarization (done), dual mic, system-audio diarization → after the meeting, Full suggests names from attendees and the transcript; you confirm with one click; confirmed voices can be remembered per person (opt-in, local) so the next meeting names them directly.

## 10. Which model does what

| Feature | Default |
| --- | --- |
| Dictation | STT provider (Soniox / local Whisper) |
| Meeting transcription | Soniox (async, diarized) |
| Meeting title | Fast — Haiku |
| Summary, intermediate summaries, speaker names | Full — Opus 5.5 |
| Assistant quick lane | Fast — Haiku (+ TTS) |
| Assistant full lane | Full — Opus 5.5 |
| Delegated work | T3 Code thread (model chosen per thread) |

## 11. No paid plan

Remove: upgrade prompts, "Pro"/"Free" badges and gates (connectors, CLI, MCP), word limits, referral, OpenWhispr account sign-in, the OpenWhispr Cloud card. Hide what only works on OpenWhispr's servers: cloud backup, team spaces, cloud sync.

## 12. Slices

| Slice | Scope |
| --- | --- |
| S1 Navigation & clean-up | Sidebar (§6), Upload removal, Dictionary and Integrations into Settings, paywall removal (§11), Settings restructure (§7) |
| S2 Meeting view | §4 incl. the input bar and timestamped notes |
| S3 Assistant | §3: Home, hotkey panel, dictation prefix, lanes, history |
| S4 Detection & names | §8 and §9 |
| S5 Wake word | optional |

Each slice: issue spec → council → build → staging verification.

## 13. Open decisions

1. Assistant history: kept in Personal Assistant (recommended) or every session as a T3 thread.
2. Legacy personal notes: read/edit under Meetings → All notes (recommended), or migrate them into meetings.
3. Speak answers aloud by default when the question was spoken?
4. Wake word: later slice, or not at all.
