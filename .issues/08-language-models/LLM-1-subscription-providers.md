---
id: LLM-1
title: "Background LLM features on the installed Claude / Codex CLIs"
status: verified (staging 2026-11-28)
priority: P1
repo: openwhispr-pa (+ PersonalAssistant for activity data)
---
## Request
In Settings > Language Model, the user can sign in with (or reuse) their existing subscriptions and use them for the chat interface and the other LLM features. It should be clear how LLM work is routed and where to see what was done.

## Current state (2026-11-28)
- App LLM features (chat agent, note formatting/summaries, dictation agent, cleanup, translation) use the upstream providers: on-device Qwen (currently selected), API-key providers (OpenAI, Anthropic, Gemini, Groq…), or OpenWhispr Cloud. There is no subscription login.
- PA backend synthesis/routing/triage runs headless subscription CLIs in a fallback chain: `agy` (Gemini) -> `claude -p` (Opus) -> `codex exec` (Sol), read-only. T3 Code is used only for Threads (voice commands are sent into T3 threads through the `t3` CLI).
- Visibility: Insights shows app API-key LLM usage (ledger) and opt-in Claude/Codex plan windows and history. Local Qwen calls and PA's CLI runs are not listed per run.

## Decision (user, 2026-11-28)
- Support every provider that's possible through the **installed CLIs**, as T3 Code does (Claude via the Claude Code CLI login, Codex via the Codex CLI login). No API keys.
- **No in-app chat**: chat and agent work happen in T3 Code (THR-3). Upstream Chat is hidden.
- Models: **Haiku** for fast work (meeting titles, intermediate section summaries, the quick spoken reply on a voice command); **Opus 5.5** as the default for full answers (final meeting summaries, speaker-name inference MTG-7). Codex is selectable as an alternative for each.

## Acceptance
- Settings > Language Model gains "Subscriptions (installed CLIs)": Claude and ChatGPT/Codex rows with status ("Signed in as <plan>", "Uses an API key, not your subscription" (disabled), "CLI not found", or Sign in) and a model picker per role: **Fast** (default Claude Haiku) and **Full** (default Claude Opus 5.5).
- Scopes in v1: note formatting/summaries (Full), intermediate section summaries (Fast), meeting titles (Fast), speaker-name inference (Full), voice quick reply (Fast, spoken through Talk-Back). Dictation cleanup, translation and the dictation agent keep their current routes. Enforced at dispatch.
- Quota, auth, timeout and protocol errors show a toast with no silent fallback to another provider.
- Insights "AI activity" as specified below.

## Technical spec
- **Runtime:** Electron main, `src/helpers/subscriptionLlm.js` (majority; PA proxy rejected: one more hop, PA dependency, and PA's runner is batch-shaped). CLIs are resolved once (login-shell PATH, then `~/.local/bin`, Homebrew) and spawned with PA's `PROVIDER_ENV_ALLOWLIST` env, so no `ANTHROPIC_API_KEY`/`OPENAI_API_KEY` reaches them, with cwd a fresh 0700 temp dir. Sender-scoped IPC, per-request cancel via `agentStreamRequestRegistry`, and a deadline from enqueue to completion; requests settle once and late events are ignored.
- **Codex (v1):** one lazy `codex app-server` (stdio JSON-RPC), exits after 10 min idle or on quit. `account/read` (ChatGPT mode + plan required); Sign in via `account/login/start` (chatgpt), `shell.openExternal`, wait for `account/login/completed`. Per call: `thread/start` {ephemeral: true, model, cwd temp, sandbox read-only, approvalPolicy untrusted, baseInstructions = app prompt, MCP/web search off via `-c`}, auto-decline every `*/requestApproval`, `turn/start`, stream `item/agentMessage/delta`, require `turn/completed` status completed, tokens from token-usage notifications, cancel with `turn/interrupt`, then kill if it doesn't stop. Field names checked against `codex app-server generate-ts` of the installed CLI.
- **Claude:** pinned `@anthropic-ai/claude-agent-sdk` (= PA's) `query()` with `pathToClaudeCodeExecutable`, `tools: []`, `mcpServers: {}`, `strictMcpConfig: true`, `settingSources: []`, `settings: {disableAllHooks: true}`, `persistSession: false`, `maxTurns: 1`, `includePartialMessages: true`, explicit `systemPrompt`, `abortController`; never `--bare` (skips the OAuth login). Status via `claude auth status --json` (claude.ai login required; API-key source disables it). Sign in opens Terminal with `claude auth login`.
- **App seams:** provider ids `codex-subscription` / `claude-subscription`, inference mode `subscription` (ModelRegistry, dictationRouting/chatRouting so unknown ids are no longer treated as local, policyRules, InferenceConfigEditor `allowedModes`). `processText` via `PROVIDER_REGISTRY` -> IPC `subscription-llm-complete`. Titles never block the summary save and respect `title_source`.
- **Activity (app):** `usage_events` gains `duration_ms`, `status` (ok|error|cancelled), `error_code`; LLM rows are kept without tokens; surfaces `chat`, `title`, `action`, `translation`; local, subscription, cloud and enterprise calls are recorded once in main. IPC `usage-ledger-activity` (paged).
- **Activity (PA):** `provider_runs(id, occurred_at, task, provider, model, duration_ms, input_tokens, output_tokens, status, error_kind)` written in `complete()`'s finally for every attempt; `GET /api/usage/activity?before=&limit=` (not gated by the history opt-in); 90-day retention.
- **Tests:** stream mapping from recorded fixtures, cancel -> interrupt/kill, approval auto-decline, no session files written, an API-key source disables Claude, scope enforcement, ledger rows without tokens, `provider_runs` on success/failure/timeout, no content columns. Measure cold and warm time-to-first-text in the installed build.

## Follow-ups (not in v1)
- Voice quick reply: the Fast-role API (`quickReply`) exists, but the fork has no spoken-reply path yet; wiring it to Talk-Back belongs to PA Slice 3 (spec 05 §2+).
- Agent SDK instead of `claude -p` once the SDK is a fork dependency.

## Council
Round 1 (2026-11-28): Opus 4, Sol 4, Gemini 4. All findings are folded in above; the split (Electron main vs PA proxy; cleanup in scope) was decided by majority.

> Amended 2026-11-29: the in-app assistant (AST-1) adds scopes `assistantQuick` (Fast) and `assistantFull` (Full); "no in-app chat" is superseded by the assistant Home.
