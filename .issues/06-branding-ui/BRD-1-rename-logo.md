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
- `electron-builder.json` productName "Personal Assistant", DMG title, permission strings, protocol name; `index.html` title; tray tooltip; menu label; i18n: replace "OpenWhispr" in UI strings of all locales (en/de reviewed by hand, others mechanical), leave legal/attribution notices crediting OpenWhispr (MIT) in About.
- **Identity safety**: package `name` stays `open-whispr`; userData pinned explicitly to `appData/open-whispr` before first use; anything keyed by the app name (`app.setName`, safeStorage/keychain service, single-instance lock) is verified so the saved Soniox key and notes stay readable after the rename — a regression test asserts the userData path and a staging check reads the key.
- **Logo**: original mark (no OpenWhispr or T3 shapes): SVG master in `src/assets/pa-logo.svg`; generated `icon.icns` (iconutil from rendered PNG set), `icon.png`, tray `iconTemplate@{1,2,3}x.png` (monochrome template), in-app logo; drop the Icon Composer `Assets.car` path for mac or regenerate it from the new mark.
