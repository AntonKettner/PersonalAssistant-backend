# PersonalAssistant

Repo-centric macOS desktop application and local control plane built with TypeScript, Bun, React, Tailwind CSS, Electron, and Swift.

## Engineering Rules

- **Stack:** TypeScript + Bun (`bun`), React 19, Tailwind CSS v4, Electron, and native Swift (`macos-helper`). Never use `npm` or `yarn`.
- **Strict Typing:** Never use `any`. Use `unknown` with Zod schemas or explicit type guards.
- **Code Style:** Keep solutions concise and straightforward. Comments must never span more than one line.
- **Privacy & Repo Hygiene:** Keep this repository completely free of real personal names, private project paths, meeting transcripts, API keys, or secrets. Runtime config lives in `~/.config/personal-assistant/`, encrypted secrets live in Electron `safeStorage` (`secrets.enc`), and state lives in `~/.local/state/personal-assistant/`.
- **Git Commits:** Never include `Co-Authored-By:` or AI attribution trailers in commit messages. Never commit `dist/` artifacts.
- **Overnight Context:** Record completed milestones, council scores, and decisions in `docs/BUILD_CONTEXT.md`.
- **Verification:** Run `bun run typecheck && bun test` after edits before committing.
