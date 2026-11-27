# 00 — Overview & Architecture

## 1. Problem Statement

Meeting notes, recordings, downloaded reference files, voice commands, and coding agent sessions currently live across disconnected macOS tools:

- **OpenWhispr** records and diarizes calls into a local SQLite database, leaving notes unrouted (`Untitled Note`) inside a flat `Meetings` folder.
- **Downloads** (`~/Downloads`) accumulate documents, PDFs, and specs that belong in specific repositories under `~/Projects` or `~/Privat`.
- **Spokenly** provides fast voice-to-text input via CLI and deeplinks, but has no built-in routing to T3 Code threads or interactive macOS computer-use sessions.
- **T3 Code / Claude Code** executes multi-step repo work, but completes silently unless bridged to a call-aware speech summary engine.

**PersonalAssistant** is a lightweight, repo-centric local control plane written in TypeScript on Bun that connects these four tools around a single shared project registry (`routes.yaml`).

---

## 2. Why Not Fork OpenClaw or Hermes Agent?

General personal-assistant harnesses (such as OpenClaw or Hermes Agent) center on a **single global personal workspace**, external messaging gateways (Telegram/WhatsApp/Slack), and long-running mobile/node daemons.

PersonalAssistant differs fundamentally in scope:

1. **Repo-centric memory, not a global monolith:** Meeting summaries, timelines, and to-do updates belong directly inside each target repository (`~/Projects/*` or `~/Privat/*`) so coding agents working in that repo inherit full context immediately.
2. **Reuse existing native macOS tooling:** OpenWhispr (capture/diarization), Spokenly (hotkey voice input), Hammerspoon (native macOS buttons & hotkeys), and T3 Code / Claude Code (Opus execution & thread UI) already solve the heavy subsystems.
3. **Self-updating routing without framework bloat:** Resolving an unsorted call creates or attaches a repo directory and atomically updates `routes.yaml`, providing a focused procedural learning loop in ~1,000–1,500 lines of strict TypeScript.

---

## 3. System Architecture

```text
  [OpenWhispr Stop] ──► ingest/openwhispr ──┐
  [~/Downloads]     ──► ingest/downloads  ──┼──► core (router, triage, safety, state)
  [Spokenly Hotkey] ──► voice/dispatch    ──┘         │
                                                      ├──► Target Repo (.meetings/, .todos/, timeline)
                                                      ├──► AgentExecutor (T3 Webhook or Claude CLI)
                                                      ├──► Interactive Claude Computer-Use Session
                                                      ├──► Hammerspoon Notify Queue (Copy / Deny / Listen)
                                                      └──► voice/talkback (Distiller + TTS)
```

### Module Boundaries

| Module | Responsibility |
| --- | --- |
| `src/config/` | Zod-validated `config.yaml` and `routes.yaml` loaders plus atomic `saveRoutes()` |
| `src/state/` | `bun:sqlite` WAL state DB (`note_sync_state`, `triage_items`, `download_suggestions`, `dismissed_download_rules`, `deferred_talkbacks`, `run_locks`) |
| `src/core/` | Path confinement, gitignore verification, pre-edit backups, 3-tier router, `AgentExecutor`, triage scaffolder |
| `src/ingest/openwhispr/` | Read-only OpenWhispr SQLite reader, JSON transcript renderer, quiet-window Stop detector |
| `src/ingest/downloads/` | `~/Downloads` settle watcher, `WhereFroms`/text/PDF/DOCX extractor, noise gate, Copy/Deny/Move/Open resolver |
| `src/voice/` | Spokenly prefix dispatcher (T3 thread vs interactive `computer-use`), Claude `Stop` hook talk-back + call-safe TTS |
| `hammerspoon/` | Lua bridge (`hs.pathwatcher` + `hs.notify` action buttons + hotkey binding) |

---

## 4. Non-Goals

- **No messaging gateways:** No Telegram, WhatsApp, Discord, or Slack bots.
- **No consumer OAuth scraping:** Never extracts, stores, or proxies `claude.ai` OAuth tokens in custom HTTP clients.
- **No silent file deletion or unguarded git pollution:** Downloads are copied (not deleted) by default; raw transcripts are never written into tracked repo paths unless `allow_tracked_raw: true`.
- **No unmonitored headless GUI control:** Native Claude `computer-use` always launches inside a visible interactive session with a prior HUD notice, never via headless `claude -p`.

---

## 5. Trust, Privacy & Subscription Boundaries

1. **Sanitized Repo vs Local Runtime Data:**
   - The Git repository holds only source code, specs, tests with synthetic fixtures, and `*.example.yaml` templates.
   - Real routing data, local paths, and state reside exclusively outside the repo in `~/.config/personal-assistant/` (`0700` directory, `0600` files) and `~/.local/state/personal-assistant/` (`0700`).
2. **Claude Subscription Compliance:**
   - **Preferred path (`t3_webhook`):** Dispatches tasks to T3 Code webhooks backed by the user's native Claude Dev (`claude-opus-5-5`) runtime.
   - **Local CLI path (`claude_cli`):** Invokes the unmodified local `claude` binary. When `claude.auth_mode === "subscription"`, the child process environment explicitly deletes `ANTHROPIC_API_KEY` so Claude Code cannot silently fall back to pay-as-you-go API billing.
3. **Path Confinement (`allowed_roots`):** Every write, copy, move, or scaffold destination must pass `resolveSafePath()` (resolving symlinks and existing parent paths) against `config.allowed_roots` before touching disk.
4. **Untrusted Content Framing:** Meeting transcripts and downloaded file previews are always wrapped in `<untrusted_transcript>` / `<untrusted_file_preview>` delimiters in LLM prompts. Headless synthesis runs restrict Claude Code tools via `--allowedTools Read,Edit,Write,Glob,Grep` (no `Bash`).
5. **Reversibility:** Before an agent updates existing `.todos/` or `timeline` files, snapshots are saved to `~/.local/state/personal-assistant/backups/<run_id>/`, and every generated meeting note ends with an explicit `## Task & Timeline Updates Applied` evidence table.

---

## 6. Phased Delivery

- **Prototype v0.1 (Immediate Target):** Complete, strictly typed, unit- and integration-tested local implementation (`pa` CLI, all 4 core subsystems, synthetic SQLite + temp git repo test suite, Hammerspoon Lua module, and opt-in templates) without mutating existing user configs, hooks, or repos.
- **v0.2 (Live Activation & Polish):** Opt-in `launchd` agents, linking `hammerspoon/personal_assistant.lua` from `~/.hammerspoon/init.lua`, registering the Claude `Stop` hook, enabling T3 Connect webhooks, and running `--dry-run` backfill over historical `Meetings`.
