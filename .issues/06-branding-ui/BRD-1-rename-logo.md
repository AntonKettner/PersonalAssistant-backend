---
id: BRD-1
title: Rename to Personal Assistant + new logo
status: verified (staging 2026-11-28)
priority: P0
repo: openwhispr-pa
---
## Request
Rename the application to **Personal Assistant** and give it a nice logo, not the OpenWhispr logo.

## Draft acceptance
- productName, window titles, menus, tray, notifications, i18n strings: "Personal Assistant".
- New original logo (app icon .icns, tray template icon, in-app mark).
- Data dir / DB path unchanged so existing notes carry over.

## Technical spec
- **Visible rename only**: `productName` "Personal Assistant" (bundle `Personal Assistant.app`), DMG title, macOS permission strings, `index.html` title, tray tooltip, explicit labels for menu roles `about`/`hide`/`quit` + `app.setAboutPanelOptions`, i18n UI strings in all locales (en/de by hand, others mechanical); About keeps the OpenWhispr (MIT) credit.
- **Identity kept**: `appId` (`com.personalassistant.openwhispr`), package `name` `open-whispr`, `app.setName("OpenWhispr")` (safeStorage service `OpenWhispr Safe Storage`, verified), keyring service `"OpenWhispr"`, OAuth scheme `openwhispr`.
- **userData**: packaged builds (production channel, used for staging) pinned to `appData/open-whispr` before the `.env` load (`main.js` ~l.85–99); the development channel stays isolated (`OpenWhispr-development`) so dev runs and agents never touch real data.
- **Credential continuity** (`secretCrypto.js`): distinguish Keychain access failure (denied / prompt dismissed) from a missing item; on access failure never generate a replacement master key and never silently fall back to safeStorage — stay locked, show "Allow Keychain access", reset the cached mode and retry. The locked state propagates to `environment.js` save paths (`_saveKey`, `_writeEnvFile`): while locked, credential changes are rejected (never written to the environment or `.env` in plaintext), `isAvailable()` reports false and `safeStorage` decryption is skipped; a successful retry reloads all secrets (`_loadAllSecrets`) and refreshes the PA secrets frame. Rewrite `master-key-backup.enc` only when it is missing or unreadable. Tests: userData pin per channel, access-failure path never replaces the key, backup-only recovery.
- **Logo**: original mark (no OpenWhispr/T3 shapes) — SVG master `src/assets/pa-logo.svg`; generated `icon.icns` (iconutil), `icon.png`, tray `iconTemplate@{1,2,3}x.png`, in-app logo; remove `CFBundleIconName`/`Assets.car` usage (or regenerate from the new mark).
