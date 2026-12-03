# Changelog

All notable changes to Masu are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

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
