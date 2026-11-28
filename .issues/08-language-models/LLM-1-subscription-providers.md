---
id: LLM-1
title: "Use existing Claude / Codex subscriptions for app LLM features"
status: specced (Claude route pending user decision)
priority: P1
repo: openwhispr-pa (+ PersonalAssistant for activity data)
---
## Request
In Settings > Language Model, the user can sign in with (or reuse) their existing subscriptions and use them for the chat interface and the other LLM features. It should be clear how LLM work is routed and where to see what was done.

## Current state (2026-11-28)
- App LLM features (chat agent, note formatting/summaries, dictation agent, cleanup, translation) use the upstream providers: on-device Qwen (currently selected), API-key providers (OpenAI, Anthropic, Gemini, Groq…), or OpenWhispr Cloud. There is no subscription login.
- PA backend synthesis/routing/triage runs headless subscription CLIs in a fallback chain: `agy` (Gemini) -> `claude -p` (Opus) -> `codex exec` (Sol), read-only. T3 Code is used only for Threads (voice commands are sent into T3 threads through the `t3` CLI).
- Visibility: Insights shows app API-key LLM usage (ledger) and opt-in Claude/Codex plan windows and history. Local Qwen calls and PA's CLI runs are not listed per run.

## Acceptance
- Settings > Language Model gains a "Subscriptions" group with ChatGPT/Codex and Claude. Each shows "Signed in as <plan>", "Uses an API key, not your subscription" (disabled), "CLI not found", or a Sign in button.
- v1 scopes: **chat**, text-only (tools unavailable, said in the picker); **note formatting/summaries**; **meeting titles** (MTG-6, separate opt-in). Not offered: dictation cleanup, translation, dictation agent, vision (paste-path latency, tools, screenshots). Enforced at dispatch so settings inheritance can't route other scopes to a subscription.
- The picker notes that calls share the user's Claude Code / Codex plan limits. Quota, auth, timeout and protocol errors show a toast (linking to Insights limits) with no silent fallback to another provider.
- Insights "AI activity": newest-first list of app LLM calls and PA background runs (App/PA badge): time, feature, provider, model, duration, tokens or "—", status. Metadata only: no prompts, replies, titles, paths or raw errors.

## Technical spec
- **Runtime:** Electron main, `src/helpers/subscriptionLlm.js` (majority; PA proxy rejected: one more hop, PA dependency, and PA's runner is batch-shaped). CLIs are resolved once (login-shell PATH, then `~/.local/bin`, Homebrew) and spawned with PA's `PROVIDER_ENV_ALLOWLIST` env, so no `ANTHROPIC_API_KEY`/`OPENAI_API_KEY` reaches them, with cwd a fresh 0700 temp dir. Sender-scoped IPC, per-request cancel via `agentStreamRequestRegistry`, and a deadline from enqueue to completion; requests settle once and late events are ignored.
- **Codex (v1):** one lazy `codex app-server` (stdio JSON-RPC), exits after 10 min idle or on quit. `account/read` (ChatGPT mode + plan required); Sign in via `account/login/start` (chatgpt), `shell.openExternal`, wait for `account/login/completed`. Per call: `thread/start` {ephemeral: true, model, cwd temp, sandbox read-only, approvalPolicy untrusted, baseInstructions = app prompt, MCP/web search off via `-c`}, auto-decline every `*/requestApproval`, `turn/start`, stream `item/agentMessage/delta`, require `turn/completed` status completed, tokens from token-usage notifications, cancel with `turn/interrupt`, then kill if it doesn't stop. Field names checked against `codex app-server generate-ts` of the installed CLI.
- **Claude (if approved):** pinned `@anthropic-ai/claude-agent-sdk` (= PA's) `query()` with `pathToClaudeCodeExecutable`, `tools: []`, `mcpServers: {}`, `strictMcpConfig: true`, `settingSources: []`, `settings: {disableAllHooks: true}`, `persistSession: false`, `maxTurns: 1`, `includePartialMessages: true`, explicit `systemPrompt`, `abortController`; never `--bare` (skips the OAuth login). Status via `claude auth status --json` (claude.ai login required; API-key source disables it). Sign in opens Terminal with `claude auth login`.
- **App seams:** provider ids `codex-subscription` / `claude-subscription`, inference mode `subscription` (ModelRegistry, dictationRouting/chatRouting so unknown ids are no longer treated as local, policyRules, InferenceConfigEditor `allowedModes`). `processText` via `PROVIDER_REGISTRY` -> IPC `subscription-llm-complete`. Chat via `subscriptionChatModel.ts`, a `LanguageModelV3` shim modeled on `enterpriseChatModel.ts` (IPC `subscription-llm-stream`; rejects non-empty tools); `chatTurnEngine` treats it as hosted, `supportsTools: false`, sending only visible text history and explicitly included text context. Titles never block the summary save and respect `title_source`.
- **Activity (app):** `usage_events` gains `duration_ms`, `status` (ok|error|cancelled), `error_code`; LLM rows are kept without tokens; surfaces `chat`, `title`, `action`, `translation`; local, subscription, cloud and enterprise calls are recorded once in main. IPC `usage-ledger-activity` (paged).
- **Activity (PA):** `provider_runs(id, occurred_at, task, provider, model, duration_ms, input_tokens, output_tokens, status, error_kind)` written in `complete()`'s finally for every attempt; `GET /api/usage/activity?before=&limit=` (not gated by the history opt-in); 90-day retention.
- **Tests:** stream mapping from recorded fixtures, cancel -> interrupt/kill, approval auto-decline, no session files written, an API-key source disables Claude, scope enforcement, ledger rows without tokens, `provider_runs` on success/failure/timeout, no content columns. Measure cold and warm time-to-first-text in the installed build.

## Decision needed
- **Claude route:** Anthropic allows signing in to the unmodified Claude Code CLI, but restricts third-party apps from routing inference through consumer plan credentials. Here it is the user's own login on their own Mac through the official binary (as PA already does with `claude -p`), but that's a judgment call for the user. Codex ships first either way.

## Council
Round 1 (2026-11-28): Opus 4, Sol 4, Gemini 4. All findings are folded in above; the split (Electron main vs PA proxy; cleanup in scope) was decided by majority.
