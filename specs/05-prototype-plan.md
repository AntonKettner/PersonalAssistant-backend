# 05 — Prototype v0.1 Implementation & Verification Plan

## 1. Repository File Layout

```text
PersonalAssistant/
├── package.json
├── tsconfig.json
├── CLAUDE.md
├── README.md
├── config/
│   ├── config.example.yaml
│   └── routes.example.yaml
├── specs/
│   ├── 00-overview.md
│   ├── 01-config-and-state.md
│   ├── 02-ingest-openwhispr.md
│   ├── 03-ingest-downloads.md
│   ├── 04-voice-and-talkback.md
│   └── 05-prototype-plan.md
├── hammerspoon/
│   └── personal_assistant.lua
├── templates/
│   ├── com.personal-assistant.watcher.plist.example
│   ├── hammerspoon-snippet.lua
│   └── claude-stop-hook.json
├── src/
│   ├── cli.ts
│   ├── config/
│   │   ├── schema.ts
│   │   └── loader.ts
│   ├── core/
│   │   ├── safety.ts
│   │   ├── router.ts
│   │   ├── executor.ts
│   │   └── triage.ts
│   ├── state/
│   │   └── db.ts
│   ├── ingest/
│   │   ├── openwhispr/
│   │   │   ├── db.ts
│   │   │   ├── render.ts
│   │   │   └── watcher.ts
│   │   └── downloads/
│   │       ├── extract.ts
│   │       └── watcher.ts
│   └── voice/
│       ├── dispatch.ts
│       └── talkback.ts
└── test/
    ├── helpers/
    │   └── fixtures.ts
    ├── config.test.ts
    ├── safety.test.ts
    ├── state.test.ts
    ├── openwhispr.test.ts
    ├── router.test.ts
    ├── executor.test.ts
    ├── triage.test.ts
    ├── downloads.test.ts
    ├── voice.test.ts
    ├── talkback.test.ts
    └── cli.test.ts
```

---

## 2. Stepwise Build Order (v0.1)

Build strictly one step at a time, running `bun run typecheck && bun test` and committing cleanly after each step:

### Step 1: Scaffold, Config, Safety Guards & SQLite State
- Initialize `package.json` (`zod`, `yaml`, `@types/bun`, scripts `typecheck` and `test`) and `tsconfig.json` (`strict: true`, `noUncheckedIndexedAccess: true`).
- Implement `src/config/schema.ts`, `src/config/loader.ts`, `src/core/safety.ts`, and `src/state/db.ts`.
- Verify: `config.test.ts` (loads example YAML, rejects path-escaping routes, tests atomic `saveRoutes`), `safety.test.ts` (symlink traversal check, `git check-ignore` enforcement, backup snapshot, `ANTHROPIC_API_KEY` stripping), `state.test.ts` (WAL mode, migrations, lease expiry + dead-PID lock recovery, `processing` crash recovery).

### Step 2: OpenWhispr Read-Only Reader, Renderer & Stop Detector
- Implement `src/ingest/openwhispr/db.ts`, `render.ts`, `watcher.ts`.
- Verify in `openwhispr.test.ts` using a synthetic temporary WAL SQLite DB:
  - Schema check fails clearly when a required column is missing.
  - Queries both `note_type = 'meeting'` and `note_type = 'personal'` inside `Meetings` folder, ignoring `deleted_at IS NOT NULL`.
  - Coalesces same-speaker chunks within 5s, resolves `speaker_mappings` and `mic` -> `self_label`, handles malformed JSON gracefully.
  - Stop detector waits for `quiet_window_sec`, ignores stale crash PIDs in `sidecar-pids/`, skips `< min_words`, re-runs idempotently on hash change, caps retries at `max_attempts`.

### Step 3: Hybrid Router, Executors & Interactive Triage Scaffolder
- Implement `src/core/router.ts`, `src/core/executor.ts`, `src/core/triage.ts`.
- Verify in `router.test.ts`, `executor.test.ts`, `triage.test.ts`:
  - Tier 1 folder/tag overrides return confidence `1.0`.
  - Tier 2 sends bounded slices inside `<untrusted_transcript>` tags and validates Zod output.
  - Tier 3 stages `< min_confidence` notes into `inbox/` + creates `triage_items`.
  - `executor.ts` refuses raw writes into tracked git paths unless `allow_tracked_raw: true`, creates backup snapshots before Opus runs, strips `ANTHROPIC_API_KEY` in `subscription` mode, restricts headless tools to `Read,Edit,Write,Glob,Grep`, and signs `t3_webhook` requests with HMAC-SHA256.
  - `triage.ts` resolves actions `[A]` attach, `[B]` scaffold new `privat_root/<Name>/` + atomically update `routes.yaml`, `[C]` scaffold + `git init -b main`, and `[D]` personal note.

### Step 4: Downloads Watcher, Extractor & Hammerspoon Bridge
- Implement `src/ingest/downloads/extract.ts`, `src/ingest/downloads/watcher.ts`, and `hammerspoon/personal_assistant.lua`.
- Verify in `downloads.test.ts`:
  - First-run seeding marks existing files `preexisting` with zero notifications.
  - Ignores `.crdownload`, `.tmp`, `.dmg`, dotfiles, and 0-byte files.
  - Settle check rejects files whose size/mtime changes between checks.
  - Extracts text previews safely from text/markdown and synthetic DOCX zip XML; parses `WhereFroms` strings cleanly.
  - Noise gate suppresses `< min_confidence` files (`ignored`, no notify JSON written).
  - Writes atomic `notify-queue/*.json`; `resolveDownloadSuggestion` executes `copy` (preserving source, generating `name-2.ext` on collision), `move`, and `deny` (persisting `sha256` rule so duplicates stay silent).

### Step 5: Voice Dispatch, Talk-Back, CLI & Opt-In Templates
- Implement `src/voice/dispatch.ts`, `src/voice/talkback.ts`, `src/cli.ts`, and `templates/*`.
- Verify in `voice.test.ts`, `talkback.test.ts`, `cli.test.ts`:
  - Prefix parser routes `"Computer, ..."` / `"Bildschirm: ..."` to interactive computer-use launcher spec (never `-p`), `"Research, ..."` / `"thread ..."` to thread/project dispatch, and handles missing Spokenly CLI clearly.
  - Talk-Back strips code blocks/markdown, falls back cleanly when distiller fails, mutes automatically and stores `deferred_talkbacks` + notify JSON when a live OpenWhispr PID is present or `talkback_muted = 1`, and tests `pa talkback --from-hook` JSON parsing (`stop_hook_active` guard).
  - `cli.ts` supports:
    - `pa init` (creates config/state dirs from `*.example.yaml` if absent)
    - `pa doctor` (checks config, routes, OpenWhispr DB access, `claude`, `spokenly`, `pdftotext`, Hammerspoon)
    - `pa meetings sync [--dry-run] [--note-id N]` and `pa meetings watch`
    - `pa triage list` and `pa triage apply <id> --action <A|B|C|D> [--project <id>] [--name <Name>] [--git]`
    - `pa downloads scan`, `pa downloads watch`, `pa downloads list`, and `pa downloads resolve <id> --action <copy|move|open|deny>`
    - `pa voice listen [--text "..."]`
    - `pa talkback --from-hook` / `pa talkback play <id>`
    - `pa mute` / `pa unmute`
    - `pa templates <launchd|hammerspoon|claude-hook>`

---

## 3. Prototype v0.1 Boundary vs v0.2 Live Activation

Prototype v0.1 **must not** modify `~/.hammerspoon/init.lua`, `~/.claude/settings.json`, `~/Library/LaunchAgents/`, or any existing user repository during automated construction or tests. Live activation happens explicitly via `pa init`, `pa doctor`, and opt-in templates in v0.2 after verifying `--dry-run` outputs.
