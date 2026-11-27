# PersonalAssistant

Repo-centric local voice, meeting, and download control plane for macOS.

## Engineering Rules

- **Runtime & Language:** TypeScript on Bun (`bun`). Never use `npm` or `yarn`.
- **Strict Typing:** Never use `any`. Use `unknown` with Zod schemas or explicit type guards.
- **Code Style:** Keep solutions concise and straightforward. Comments must never span more than one line.
- **Privacy & Repo Hygiene:** Keep this repository completely free of real personal names, private project paths, meeting transcripts, or secrets. Real configuration lives in `~/.config/personal-assistant/` and state lives in `~/.local/state/personal-assistant/`.
- **Git Commits:** Never include `Co-Authored-By:` or AI attribution trailers in commit messages.
- **Verification:** Run `bun run typecheck && bun test` after edits before committing.
