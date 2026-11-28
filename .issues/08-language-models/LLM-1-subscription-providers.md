---
id: LLM-1
title: "Use existing Claude / Codex subscriptions for app LLM features"
status: draft
priority: P1
repo: openwhispr-pa (+ PersonalAssistant for activity data)
---
## Request
In Settings > Language Model, the user can sign in with (or reuse) their existing subscriptions and use them for the chat interface and the other LLM features. It should be clear how LLM work is routed and where to see what was done.

## Current state (2026-11-28)
- App LLM features (chat agent, note formatting/summaries, dictation agent, cleanup, translation) use the upstream providers: on-device Qwen (currently selected), API-key providers (OpenAI, Anthropic, Gemini, Groq…), or OpenWhispr Cloud. There is no subscription login.
- PA backend synthesis/routing/triage runs headless subscription CLIs in a fallback chain: `agy` (Gemini) -> `claude -p` (Opus) -> `codex exec` (Sol), read-only. T3 Code is used only for Threads (voice commands are sent into T3 threads through the `t3` CLI).
- Visibility: Insights shows app API-key LLM usage (ledger) and opt-in Claude/Codex plan windows and history. Local Qwen calls and PA's CLI runs are not listed per run.

## Draft acceptance
- Language Model settings gain a "Subscriptions" group: Claude (Claude Code login) and ChatGPT/Codex (Codex login). Each shows "Signed in as <plan>" or a Sign in button. Detection is read-only (Agent SDK account info / `codex login status`); Sign in starts the CLI's own browser login.
- Each LLM feature (chat, summaries, titles, formatting, cleanup) can pick a subscription model like any other provider. Chat streams.
- An "AI activity" list (Insights) shows every LLM call: feature, provider, model, duration, tokens when known. It includes PA backend runs (from `pa.sock /api/usage`).
- No prompts or transcripts are stored in the activity list; numbers and metadata only.

## Open design points (council before implementation)
- Claude: Agent SDK `query()` with tools disabled and `pathToClaudeCodeExecutable` (verified for usage limits) vs `claude -p --output-format stream-json`.
- Codex: `codex app-server` (streaming, already used for rate limits) vs `codex exec --json`.
- Latency for dictation cleanup (CLI start-up 2–5 s): allow, but warn in the picker.
- Run in Electron main or proxy through PA backend's provider runner (one place for the subscription logic, but it adds streaming to `pa.sock`).
