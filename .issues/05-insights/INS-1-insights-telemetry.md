---
id: INS-1
title: Insights with STT, LLM and subscription telemetry
status: specced
priority: P1
repo: openwhispr-pa
---
## Request
Insights is dull. Show much more telemetry, similar to T3 Code: speech usage by provider and realtime vs async, LLM usage, and subscription usage. Reuse most code from the public T3 Code repo.

## Draft acceptance
- STT minutes per provider, split realtime/async, over time.
- LLM tokens/cost per provider/model (synthesis, summaries, commands).
- Subscription usage (e.g. Claude 5 h / weekly windows) where an API exists.
- Ported T3 Code components credited per their license.

## Technical spec
- **STT/LLM ledger (app)**: idempotent table `usage_events(id, occurred_at, kind 'stt'|'llm', surface 'dictation'|'meeting'|'upload'|'command'|'summary'|'action', provider, model, mode 'realtime'|'async', audio_seconds, input_tokens, output_tokens, cost_usd, cost_source)`; written at each STT session end, file/section transcription, and app LLM call (Vercel `ai` usage). Numbers only.
- **Subscription windows (PA backend `GET /api/usage/limits`)**, opt-in toggle "Show subscription usage" (default on? no — off until the user enables it in Insights): Claude via `GET https://api.anthropic.com/api/oauth/usage` with the Claude Code OAuth token read on demand through `/usr/bin/security find-generic-password -s "Claude Code-credentials" -w` (Apple-signed tool, so one "Always Allow" survives app rebuilds); token never logged, cached or persisted. Codex via `codex app-server` JSON-RPC `account/rateLimits/read`. Any failure -> "unavailable". Cached 60 s. Window mapping ported from T3 Code `claudeUsageLimits.ts`/`codexUsageLimits.ts` (MIT notice).
- **Agent token history (`GET /api/usage/history`)**, separate opt-in toggle (default off): incremental scan of Claude Code / Codex session JSONL that extracts only usage fields per record (content discarded immediately, never stored or logged), aggregated per day/provider/model, priced with the LiteLLM table (cached daily); only numeric aggregates persisted.
- **InsightsView**: keep dictation stats; add cards: subscription windows (bars + reset time), STT minutes by provider stacked realtime/async (day/week/month), app LLM tokens/cost by provider/model, agent token history (when enabled). In-house SVG charts, no new chart lib.
- Tests: ledger writes from mocked sessions, window mappers, JSONL scanner on synthetic fixtures (asserts no content retained).
