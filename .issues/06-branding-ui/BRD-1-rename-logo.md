---
id: BRD-1
title: Rename to Personal Assistant + new logo
status: specced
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
- **Visible rename only**: `productName` "Personal Assistant" (bundle `Personal Assistant.app`), DMG title, macOS permission strings, `index.html` title, tray tooltip, menu labels set explicitly, i18n UI strings in all locales (en/de by hand, others mechanical); About keeps the OpenWhispr (MIT) credit.
- **Identity kept**: `appId` (`com.personalassistant.openwhispr`, TCC grants + PA bundle-id config), package `name` `open-whispr`, `app.setName("OpenWhispr")` (keychain/safeStorage naming), keyring service `"OpenWhispr"` (`secretCrypto.js`), OAuth scheme `openwhispr`.
- **userData pinned** to `appData/open-whispr` for every channel, replacing `configureChannelUserDataPath` (`main.js` ~l.85) and running before the `.env` load (~l.99); staging builds use the `production` channel.
- **Credential continuity**: verify which name Electron's safeStorage keychain service uses for the renamed bundle; after the master key is read via keyring, rewrite `master-key-backup.enc` with the current safeStorage so both formats stay valid. Regression tests: userData path, backup rewrite. Staging check: saved Soniox key readable after install.
- **Logo**: original mark (no OpenWhispr/T3 shapes) — SVG master `src/assets/pa-logo.svg`; generated `icon.icns` (iconutil), `icon.png`, tray `iconTemplate@{1,2,3}x.png`, in-app logo; remove `CFBundleIconName`/`Assets.car` usage (or regenerate from the new mark).
