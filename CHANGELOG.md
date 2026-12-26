# Changelog

All notable changes to Masu are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [1.3.0] - 2026-12-27

- This computer: an optional block (Settings → Display → This computer, off by default) shows RAM, swap and CPU use in the menu and on the desktop card. It is read from `/proc` every 5 seconds, and only while the block is on screen. RAM and swap turn orange or red when programs have to wait for memory (the kernel's pressure numbers), not when they are merely full.
- Fixed: with several accounts the menu could be taller than the screen, which pushed Refresh now and Settings off it. The account list now scrolls.
- Fixed: `MASU_DEMO=1` wrote its made-up accounts to `~/.cache/masu/usage.json`, so the top bar showed them and an account whose login had expired kept them as its last numbers. Demo data is no longer written anywhere, and a cache written this way by an older version is ignored.

## [1.2.0] - 2026-12-06

- Hermes Agent: an optional setting (Settings → Accounts → Hermes Agent, off by default) adds “Use in Hermes Agent” under each Claude Code account in the menu. It switches which Claude Code login Hermes Agent's Claude subscription provider uses, through `hermes config set`. The account in use is marked with ◆ in the top bar and a “Hermes” badge in the menu and on the desktop card. Masu reads the setting again whenever Hermes' `config.yaml` changes, so switches made elsewhere show up too.
- COSMIC (Pop!_OS 24.04) support: Masu as a plugin for the cbar panel applet, with a one-command installer (`integrations/cosmic/install.sh`). CI runs the installer on Ubuntu 24.04.

## [1.1.1] - 2026-11-30

- Fixed estimated session resets for desktop-app accounts after the app was closed for a while (for example overnight): the earliest possible reset could show a time in the past. Estimated ranges now never start before the current time.
- Added tests for the desktop-app reset estimates; CI runs them on every GNOME version.

## [1.1.0] - 2026-11-29

- Rewrote the data code in GJS (`lib/usage.js`), shared by the extension, the settings window and the `masu` command. Python is no longer needed, as extensions.gnome.org requires.
- Network requests and file reads no longer block GNOME Shell: they are asynchronous and cancelled when the extension is turned off.
- The `masu` command is now a GJS script installed by the .deb package; the extension zip contains only the extension.
- The extension description now says the settings window can copy sign-in commands to the clipboard.
- Error notes such as "rate-limited, next try" and "last sample" follow your 12/24-hour clock setting.

## [1.0.0] - 2026-11-29

First public release.

- Session (5-hour), weekly and per-model weekly usage for any number of Claude accounts, with reset times and live countdowns.
- Claude Code logins (`~/.claude` and any `CLAUDE_CONFIG_DIR` folder), read through the same usage endpoint as Claude Code's `/usage`.
- Accounts used only in the Claude desktop app work with no setup: Masu reads the usage samples the app records itself. Reset times for these are estimated and marked "est.".
- Top-bar indicator with a letter and percentage per account, plus a card on the desktop.
- Settings window: detect accounts, rename, reorder and hide them, and choose the top-bar number, card position, colour thresholds and refresh interval.
- `masu` terminal command (`masu`, `masu --json`, `masu --detect`).
- Read-only: never writes, refreshes or uploads login tokens. Backs off automatically when rate-limited and keeps the last numbers, marked as cached, when offline.
- Tested on GNOME Shell 46–51 (Ubuntu 24.04 to 26.10).
