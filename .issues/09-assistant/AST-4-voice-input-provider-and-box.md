---
id: AST-4
title: Assistant voice input works with Soniox, closes on Option, one designed input box
status: in-progress (merged app c0c6eeb2b; in the 2026-12-10 installed build, awaiting on-screen verification)
priority: P0
repo: openwhispr-pa (+ text-and-speech-input)
---
## Request (voice notes 2026-12-01)
1. **Dictation doesn't work at all.** The assistant overlay (Option key) only shows "This provider only supports live transcription. Choose another provider…". Live transcription *should* be used here, and Soniox also supports batch/file transcription (`stt-async-v6`, see STT-3) — so the provider must not be classed as streaming-only.
2. **Overlay doesn't close** when Option is pressed again; it stays open afterwards.
3. **Design is bad.** The overlay should be exactly **one box**: the text-and-speech input box from the user's own package `~/Privat/text-and-speech-input` (unpublished, v0.2.0, React `SpeechInput`, has a Soniox backend), in its proper design — not the current multi-part UI.

## Pointers
- `src/components/chat/useVoiceDraft.ts:120-133` — mic always takes the batch file path; `resolveFileTranscriptionRoute` returns `STREAMING_ONLY_PROVIDER` for the configured provider -> mic disabled. Used by `ChatInput.tsx`, `agent/useAgentVoice.ts`, `agent/AgentWindow.tsx`.
- Locale keys `voiceDraftStreamingOnly`, `streamingOnlyProvider` (`src/locales/*/translation.json`).
- Option hotkey toggle for the agent window (main process hotkey + `AgentWindow.tsx`).

## Draft acceptance
- With Soniox configured, Option opens the box, speech streams in live (realtime `stt-rt-v6`), text appears in place; no streaming-only warning. Soniox file transcription keeps working for uploads/retries.
- Option again (or Esc) closes the overlay every time; no stale overlay.
- The overlay is a single `SpeechInput` box from `text-and-speech-input`, consumed as a local dependency (no npm publish), styled per the package design and the PA tokens.
- No app rebuild/install until the user asks.

## Findings (2026-12-01)
- The Option window (`?agent=true`) renders `src/components/assistant-voice/AssistantPanel.tsx` in this fork, not `agent/AgentWindow.tsx` (dead code here). The pointers above were for AgentWindow.
- Routing in the installed build already sends Soniox file takes to `stt-async-v6`; the warning came from the old batch-take panel. The fix is live streaming in the box, not a routing change.
- Option never closed because the panel's hotkey handler only started or stopped a take.

## Implementation (openwhispr-pa, branch `feature/ast-4-assistant-speech-box`)
- The panel is one `SpeechInput` (`text-and-speech-input`, `file:../text-and-speech-input`, Vite dedupes React) styled with the PA tokens.
- `assistantSpeechProvider.ts`: Soniox streams live through main's dictation realtime socket (`soniox-realtime`, key stays in main); any other provider transcribes each utterance through the batch `transcribeFile` path.
- Option on a hidden panel opens it and listens; Option while listening with words sends; any other press, and Esc, closes (`panelVoice.ts`, tested). A send hides the panel first, so the talk-back status overlay shows the steps and answer.
- Main's dictation stop ends only the stream the calling window opened; talk-back decides the overlay once per request.
- Review: 5 Sol rounds (gpt-6.2-sol); every blocker and should fixed, the last (wake quiet timer with a batch provider) after the final round.
- Verified with typecheck, lint and tests only; no app rebuild until the user asks. Untested: live Soniox in the running app, the panel's look.
- Packaging later needs `~/Privat/text-and-speech-input/dist` built (it is gitignored; `bun run build` there).
