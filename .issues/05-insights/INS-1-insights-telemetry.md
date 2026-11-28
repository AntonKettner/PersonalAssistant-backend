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
- **STT ledger (app)**: table `usage_events(id, occurred_at, kind 'stt'|'llm', surface 'dictation'|'meeting'|'upload'|'command'|'summary'|'action', provider, model, mode 'realtime'|'async', audio_seconds, input_tokens, output_tokens, cost_usd, cost_source)`; written at every STT session end / file transcription / section transcription and every app LLM call (Vercel `ai` usage object).
- **Agent usage (PA backend)** `GET /api/usage`: (a) subscription windows — Claude via `GET https://api.anthropic.com/api/oauth/usage` with the Claude Code OAuth token from the macOS Keychain (item `Claude Code-credentials`), Codex via `codex app-server` JSON-RPC `account/rateLimits/read`; both unofficial -> "unavailable" on any failure, cached 60 s; (b) token/cost history from Claude Code `~/.claude/projects/**/*.jsonl` and Codex sessions — only usage fields are parsed, message content is never read or stored — with an incremental scan cache and LiteLLM pricing table (cached daily). Shapes ported from T3 Code `providerUsageLimits.ts` / `usage.ts` with MIT notice.
- **InsightsView**: keep the dictation stats, add cards: subscription windows (bars with reset time), STT minutes by provider stacked realtime/async (day/week/month), LLM tokens/cost by provider/model, agent usage history chart, top surfaces. Charts in-house SVG (no new chart lib).
- Tests: ledger writes from mocked sessions, usage mappers (Claude/Codex window mapping), jsonl scanner on fixture files.
