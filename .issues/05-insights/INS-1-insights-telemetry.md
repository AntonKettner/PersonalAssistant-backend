---
id: INS-1
title: Insights with STT, LLM and subscription telemetry
status: verified (staging 2026-11-28)
priority: P1
repo: openwhispr-pa + PersonalAssistant
---
## Request
Insights is dull. Show much more telemetry, similar to T3 Code: speech usage by provider and realtime vs async, LLM usage, and subscription usage. Reuse most code from the public T3 Code repo.

## Draft acceptance
- STT minutes per provider, split realtime/async, over time.
- LLM tokens/cost per provider/model (synthesis, summaries, commands).
- Subscription usage (e.g. Claude 5 h / weekly windows) where an API exists.
- Ported T3 Code components credited per their license.

## Technical spec
- **Ledger (app)**: idempotent table `usage_events(id, occurred_at, kind 'stt'|'llm', surface 'dictation'|'meeting'|'upload'|'command'|'summary'|'action'|'title'|'cleanup', provider, model, mode 'realtime'|'async', audio_seconds, overhead_seconds, input_tokens, output_tokens, cost_usd, cost_source)`. Written at STT session end, file/section transcription (anchor seconds as `overhead_seconds`), and every app LLM call — `ReasoningService.processText` provider responses (`PROVIDER_REGISTRY` providers' usage fields) and Vercel `ai` usage. Numbers only.
- **PA backend** (repo: PersonalAssistant), two opt-in toggles persisted in PA config, enforced server-side (fail closed):
  - `GET /api/usage/limits` ("Show subscription usage"): Claude via the Claude Agent SDK usage control request (verified from a compiled binary: `query()` with a never-yielding prompt, `pathToClaudeCodeExecutable` = resolved `claude`, `usage_EXPERIMENTAL_…({ skipBehaviors: true })`, then abort; SDK version pinned; method missing -> "unavailable"; the `claude` CLI handles its own credentials — PA never reads the Keychain or OAuth tokens); Codex via `codex app-server` JSON-RPC `account/rateLimits/read` (CLI resolved like others, process terminated after the read). Failure -> "unavailable". Cached 60 s. Window mapping ported from T3 Code `claudeUsageLimits.ts` / `codexUsageLimits.ts` (MIT notice).
  - `GET /api/usage/history` ("Include Claude Code / Codex usage history", default off): incremental scan of session JSONL extracting only usage fields per record (content discarded immediately, never stored or logged), aggregated per day/provider/model, priced with the LiteLLM table (cached daily); only numeric aggregates persisted. Port of T3 Code's usage scan (MIT notice).
- **InsightsView**: dictation stats kept; cards: subscription windows (bars + reset time), STT minutes by provider stacked realtime/async (day/week/month), app LLM tokens/cost by provider/model, agent usage history (when enabled). In-house SVG charts.
- Tests: ledger writes from mocked sessions/LLM responses, window mappers, JSONL scanner on synthetic fixtures (asserts no content retained), toggles fail closed.

## Change 2026-12-01
Time range selector (Habermas Machine style, merged 53fd1ab6a): default is the **last 30 days**, not all time (user voice note). All time stays selectable.
