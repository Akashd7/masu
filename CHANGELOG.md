# Changelog

All notable changes to Masu are listed here. Versions follow [Semantic Versioning](https://semver.org/).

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
