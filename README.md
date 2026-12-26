<p align="center">
  <img src="docs/logo.svg" width="112" alt="Masu logo: a square wooden measuring box">
</p>

<h1 align="center">Masu 枡</h1>

<p align="center">
  <b>Multi-Claude usage tracker for GNOME</b><br>
  Every Claude account's session and weekly limits, and when they reset, in your top bar and on your desktop.
</p>

<p align="center">
  <a href="https://github.com/akashd7/masu/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/akashd7/masu?color=c28543"></a>
  <a href="https://github.com/akashd7/masu/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/akashd7/masu/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="GNOME 46 to 51" src="https://img.shields.io/badge/GNOME-46%E2%80%9351-4a86cf">
  <a href="LICENSE"><img alt="License: GPL-2.0-or-later" src="https://img.shields.io/badge/license-GPL--2.0--or--later-blue"></a>
</p>

<table>
  <tr>
    <td><img src="docs/menu.png" alt="Masu top-bar menu with two Claude accounts"></td>
    <td><img src="docs/card.png" alt="Masu card on the desktop"></td>
  </tr>
  <tr>
    <td align="center"><sub>Top bar and menu</sub></td>
    <td align="center"><sub>Desktop card</sub></td>
  </tr>
</table>

A *masu* is the square wooden box once used in Japan to measure rice and sake. This one measures how much Claude you have left.

## Why

If you use more than one Claude account (work and personal, a Team seat and a Max plan, one in Claude Code and one in the desktop app), checking `/usage` in each is tedious, and running out mid-task is worse. Masu shows them all at a glance.

## Features

- **Several accounts side by side.** One letter and percentage per account in the top bar, full detail in the menu.
- **Claude Code and the Claude desktop app.** Accounts you only use in the desktop app work with zero setup.
- **Every limit the plan has:** the 5-hour session, the weekly limit and per-model weekly limits, each with its reset time and a live countdown.
- **A desktop card** on the wallpaper, below your windows, in any corner.
- **Colour-coded** green, orange and red at thresholds you choose.
- **Resilient:** keeps the last numbers (marked *cached*) when offline, and backs off on its own when the usage service rate-limits.
- **Read-only and local:** no servers, no telemetry, and it never writes, refreshes or uploads your login.
- **`masu` terminal command** for the same numbers in a shell.
- **This computer (optional, off by default).** RAM, swap and CPU use under your accounts, in the menu and on the desktop card. RAM and swap turn orange or red when programs have to wait for memory, not just because they are full.
- **Hermes Agent (optional, off by default).** Choose which of your Claude Code logins [Hermes Agent](https://github.com/NousResearch/hermes-agent) uses, from the Masu menu; the one in use is marked ◆ in the top bar. Masu changes only Hermes' setting (`hermes config set`), never a Claude login.

## Install

Download the files from the [latest release](https://github.com/akashd7/masu/releases/latest).

**Ubuntu / Debian**

```bash
sudo apt install ./masu_1.1.1_all.deb
```

**Other distributions**

```bash
gnome-extensions install --force masu@akashd7.github.io.shell-extension.zip
```

Then **log out and back in** (GNOME on Wayland only loads new extensions at login) and turn on **Masu** in the Extensions app, or run:

```bash
gnome-extensions enable masu@akashd7.github.io
```

Requirements: GNOME Shell 46 or newer (Ubuntu 24.04 and later, Fedora 40 and later), and Claude Code and/or the Claude desktop app. Nothing else to install.

### COSMIC (Pop!_OS 24.04)

COSMIC does not run GNOME extensions, so Masu comes as a plugin for [cbar](https://github.com/alexandreprates/cbar), a scriptable COSMIC panel applet. One command installs both, for your user only:

```bash
curl -fsSL https://raw.githubusercontent.com/akashd7/masu/main/integrations/cosmic/install.sh | bash
```

Then add **cbar** to the panel: COSMIC Settings → Desktop → Panel → Configure panel applets → Add applet. The panel shows each account's letter and percentage; the popup has bars, reset times, Refresh, Detect accounts and Edit settings. It refreshes every 3 minutes and uses the same data code and settings file as the GNOME extension. Run the command again to update.

## Accounts

Masu looks for accounts the first time it runs. Open **Settings → Accounts → Detect** to look again.

| You use the account in | What Masu needs |
|---|---|
| Claude Code (`~/.claude`) | Nothing. |
| Claude Code with a second login | A one-time sign-in to its own folder (below). |
| The Claude desktop app only | Nothing. For exact reset times, also do the one-time sign-in. |

Add a second Claude Code account by signing it in to its own folder. The sign-in goes through Anthropic's own login page, so switch accounts in your browser first, or open the link in a private window:

```bash
CLAUDE_CONFIG_DIR=~/.claude-work claude auth login
```

Use that account in Claude Code with `CLAUDE_CONFIG_DIR=~/.claude-work claude`.

Limits belong to the account, not the app: each account's numbers include everything you do in Claude Code, the desktop app and claude.ai.

## How it works

| Source | Where the numbers come from | Freshness |
|---|---|---|
| Claude Code login | Masu reads the token in `<folder>/.credentials.json` and asks `api.anthropic.com/api/oauth/usage`, the same endpoint behind Claude Code's `/usage`. | Every 3 minutes (configurable). |
| Claude desktop app | Masu reads `~/.config/Claude/plan-usage-history.json`, where the app records your usage about every 15 minutes while it is open. Reset times are worked out from that history and marked **est.** | About 15 minutes, while the app is open. |

Everything is plain GJS (GNOME's JavaScript): `lib/usage.js` collects the numbers asynchronously and caches them in `~/.cache/masu/usage.json`, and the extension draws them. The `masu` command uses the same code.

The optional "This computer" block is separate (`lib/system.js`). It reads `/proc/meminfo`, `/proc/stat` and `/proc/pressure/memory` every 5 seconds while the block is on screen, and keeps nothing.

## Privacy and security

- Runs entirely on your computer. The only network request goes to `api.anthropic.com`, to ask for your own usage.
- Never writes, refreshes, copies or uploads login tokens. Claude Code keeps its own login fresh while you use it. If a login expires, Masu shows the last numbers as *cached* and asks you to open Claude Code once.
- No analytics, no crash reporting, no accounts.

## Settings

Everything is in the settings window (top-bar menu → **Settings**) and is saved to `~/.config/masu/config.json`:

<p align="center"><img src="docs/settings.png" width="520" alt="Masu settings window, Accounts page"></p>

| Key | Default | Meaning |
|---|---|---|
| `accounts` | detected | List of `{name, short, config_dir, desktop_app, enabled}` |
| `panel_metric` | `session` | Top-bar number: `session`, `weekly` or `highest` |
| `panel_show_reset` | `false` | Add a countdown after each percentage |
| `desktop_widget` | `true` | Show the desktop card |
| `desktop_position` | `top-right` | `top-right`, `top-left`, `bottom-right` or `bottom-left` |
| `warn_at` / `crit_at` | `60` / `85` | Percentages where colours turn orange and red |
| `interval_sec` | `180` | Seconds between checks (minimum 60) |
| `system_stats` | `false` | Show this computer's RAM, swap and CPU use |
| `hermes_integration` | `false` | Show and switch the Claude Code login Hermes Agent uses |

## Terminal

```text
masu               fetch and print a summary
masu --json        the same, as JSON
masu --detect      list the Claude accounts found on this computer
MASU_DEMO=1 masu   made-up data, for screenshots (never saved)
```

The command comes with the .deb package. From a source checkout, run `gjs -m cli/masu.js`.

## Troubleshooting

- **Nothing in the top bar after installing:** log out and back in, then enable Masu.
- **"login expired":** open Claude Code with that account once. Masu never refreshes logins itself.
- **A desktop-app account stopped updating:** the app records usage only while it is open, so Masu shows when the last sample was taken.
- **"rate-limited":** Masu waits 5 minutes, then longer, before asking again. Avoid refresh intervals under 3 minutes.
- **The card sits under desktop icons:** move it to another corner in Settings → Display.

## Building from source

```bash
./packaging/build.sh                                   # dist/: .deb, .zip, SHA256SUMS
tests/headless-test.sh out --src extension --prefs     # boots an invisible GNOME Shell with demo data
gjs -m tests/system-test.js                            # RAM, swap and CPU readings on made-up /proc files
tests/estimate-test.sh && tests/demo-test.sh           # reset estimates; demo data stays out of the cache
```

The headless test uses its own D-Bus session, XDG folders and settings backend, so it does not touch your running desktop. CI runs it against GNOME 46–51 on every push, and pushing a `v*` tag publishes a release.

## Disclaimer

Masu is an unofficial, independent project. It is not affiliated with, endorsed by or supported by Anthropic. "Claude" is a trademark of Anthropic, PBC. Masu relies on an undocumented usage endpoint that may change or disappear without notice.

## License

[GPL-2.0-or-later](LICENSE).
