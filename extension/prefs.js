// SPDX-License-Identifier: GPL-2.0-or-later
// Masu settings window. Everything is stored in ~/.config/masu/config.json,
// which the extension watches and reads.

import Adw from 'gi://Adw';
import Gtk from 'gi://Gtk';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {ExtensionPreferences} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {DEFAULTS, MasuClient, accountKey} from './lib/usage.js';
import {HermesLink} from './lib/hermes.js';

const METRICS = [['session', 'Session (5h)'], ['weekly', 'Weekly'], ['highest', 'Highest limit']];
const POSITIONS = [['top-right', 'Top right'], ['top-left', 'Top left'], ['bottom-right', 'Bottom right'], ['bottom-left', 'Bottom left']];
const SOURCES = ['Claude Code login', 'Claude desktop app'];
const REPO = 'https://github.com/akashd7/masu';

function loginCommand(dir) {
    return !dir || dir === '~/.claude' ? 'claude auth login' : `CLAUDE_CONFIG_DIR=${dir} claude auth login`;
}

export default class MasuPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        this._window = window;
        this._client = new MasuClient();
        this._cfgPath = this._client.paths.config;
        this._firstRun = false;
        this._cfg = this._load();
        this._saveId = 0;

        window.set_default_size(660, 780);
        window.search_enabled = false;
        window.add(this._accountsPage());
        window.add(this._displayPage());
        window.add(this._aboutPage());
        window.connect('close-request', () => {
            this._flush();
            this._client.destroy();
            return false;
        });
        if (this._firstRun)
            this._onDetect().catch(e => console.warn(`[masu] ${e}`));
    }

    // ------------------------------------------------------------ storage
    _load() {
        // Synchronous reads are fine here: this runs in the settings process, not in GNOME Shell.
        let cfg = null;
        try {
            const [, bytes] = Gio.File.new_for_path(this._cfgPath).load_contents(null);
            cfg = JSON.parse(new TextDecoder().decode(bytes));
        } catch {
            this._firstRun = true;
        }
        cfg = cfg && typeof cfg === 'object' ? cfg : {};
        return {...DEFAULTS, ...cfg, accounts: Array.isArray(cfg.accounts) ? cfg.accounts : []};
    }

    _write() {
        try {
            const dir = GLib.path_get_dirname(this._cfgPath);
            GLib.mkdir_with_parents(dir, 0o755);
            const bytes = new TextEncoder().encode(`${JSON.stringify(this._cfg, null, 2)}\n`);
            Gio.File.new_for_path(this._cfgPath).replace_contents(bytes, null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            this._toast(`Could not save settings: ${e.message}`);
        }
    }

    _save() {
        if (this._saveId)
            GLib.source_remove(this._saveId);
        this._saveId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, 400, () => {
            this._saveId = 0;
            this._write();
            return GLib.SOURCE_REMOVE;
        });
    }

    _flush() {
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
            this._write();
        }
    }

    _toast(title) {
        this._window.add_toast(new Adw.Toast({title, timeout: 3}));
    }

    _copy(text) {
        this._window.get_clipboard().set(text);
        this._toast('Copied to clipboard');
    }

    // ------------------------------------------------------------ widgets
    _commandRow(title, command) {
        const row = new Adw.ActionRow({title, subtitle: command, use_markup: false, subtitle_selectable: true});
        row.add_css_class('property');
        const copy = new Gtk.Button({icon_name: 'edit-copy-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Copy command'});
        copy.add_css_class('flat');
        copy.connect('clicked', () => this._copy(row.subtitle));
        row.add_suffix(copy);
        return row;
    }

    _combo(title, subtitle, options, value, onChange) {
        const row = new Adw.ComboRow({title, subtitle, model: Gtk.StringList.new(options.map(o => o[1]))});
        row.selected = Math.max(0, options.findIndex(o => o[0] === value));
        row.connect('notify::selected', () => onChange(options[row.selected][0]));
        return row;
    }

    _spin(title, subtitle, min, max, value, onChange) {
        const row = Adw.SpinRow.new_with_range(min, max, 1);
        row.title = title;
        row.subtitle = subtitle;
        row.value = value;
        row.connect('notify::value', () => onChange(row.value));
        return row;
    }

    _switch(title, subtitle, value, onChange) {
        const row = new Adw.SwitchRow({title, subtitle, active: value});
        row.connect('notify::active', () => onChange(row.active));
        return row;
    }

    // ------------------------------------------------------------ accounts page
    _accountsPage() {
        const page = new Adw.PreferencesPage({title: 'Accounts', icon_name: 'system-users-symbolic'});

        this._group = new Adw.PreferencesGroup({
            title: 'Claude accounts',
            description: 'Limits are per account: each one counts everything you do in Claude Code, the desktop app and claude.ai.',
        });
        const buttons = new Gtk.Box({spacing: 6, valign: Gtk.Align.CENTER});
        const detect = new Gtk.Button({label: 'Detect', tooltip_text: 'Find Claude Code logins and the Claude desktop app on this computer'});
        detect.connect('clicked', () => this._onDetect().catch(e => console.warn(`[masu] ${e}`)));
        const add = new Gtk.Button({icon_name: 'list-add-symbolic', tooltip_text: 'Add an account by hand'});
        add.connect('clicked', () => this._onAdd());
        buttons.append(detect);
        buttons.append(add);
        this._group.set_header_suffix(buttons);
        page.add(this._group);
        this._rows = [];
        this._fillAccounts();

        const installed = Boolean(new HermesLink(this._client.paths.home).command());
        const hermes = new Adw.PreferencesGroup({
            title: 'Hermes Agent',
            description: 'For Hermes Agent’s Claude subscription provider. Masu changes only Hermes’ own setting, through the hermes config set command, never a Claude login. The switch applies from Hermes’ next message.',
        });
        hermes.add(this._switch('Choose the account Hermes Agent uses',
            installed
                ? 'Adds “Use in Hermes Agent” under each Claude Code account in the menu, and marks the one in use with ◆ in the top bar'
                : 'The hermes command was not found on this computer',
            this._cfg.hermes_integration === true, v => {
                this._cfg.hermes_integration = v;
                this._save();
            }));
        page.add(hermes);

        const help = new Adw.PreferencesGroup({
            title: 'Add another Claude Code account',
            description: 'Each extra account gets its own Claude Code folder. Sign in once through Anthropic’s login page (switch accounts in your browser first, or open the link in a private window), then press Detect.',
        });
        help.add(this._commandRow('Sign in a second account', loginCommand('~/.claude-work')));
        help.add(this._commandRow('Use it in Claude Code', 'CLAUDE_CONFIG_DIR=~/.claude-work claude'));
        page.add(help);

        const desk = new Adw.PreferencesGroup({
            title: 'Accounts used in the Claude desktop app',
            description: 'Work without any setup: Masu reads the usage the desktop app records about every 15 minutes while it is open. Reset times are estimated from that history and marked “est.”. For exact numbers, also sign that account in to Claude Code in the folder set on its row.',
        });
        page.add(desk);
        return page;
    }

    _fillAccounts() {
        for (const row of this._rows)
            this._group.remove(row);
        this._rows = [];
        if (!this._cfg.accounts.length) {
            const empty = new Adw.ActionRow({
                title: 'No accounts yet',
                subtitle: 'Press Detect, or sign in with Claude Code first.',
            });
            this._group.add(empty);
            this._rows.push(empty);
            return;
        }
        this._cfg.accounts.forEach((acc, i) => {
            const row = this._accountRow(acc, i);
            this._group.add(row);
            this._rows.push(row);
        });
    }

    _describe(acc) {
        return acc.desktop_app ? 'Claude desktop app' : `Claude Code · ${acc.config_dir || '~/.claude'}`;
    }

    _accountRow(acc, index) {
        const row = new Adw.ExpanderRow({title: acc.name || 'Account', subtitle: this._describe(acc), use_markup: false});
        const toggle = new Gtk.Switch({active: acc.enabled !== false, valign: Gtk.Align.CENTER, tooltip_text: 'Show this account'});
        toggle.connect('notify::active', () => {
            acc.enabled = toggle.active;
            this._save();
        });
        row.add_suffix(toggle);

        const name = new Adw.EntryRow({title: 'Name', text: acc.name || ''});
        name.connect('changed', () => {
            acc.name = name.text;
            row.title = name.text || 'Account';
            this._save();
        });
        row.add_row(name);

        const short = new Adw.EntryRow({title: 'Top-bar label (1–2 characters)', text: acc.short || ''});
        short.connect('changed', () => {
            acc.short = short.text.trim().slice(0, 2);
            this._save();
        });
        row.add_row(short);

        const source = new Adw.ComboRow({title: 'Source', model: Gtk.StringList.new(SOURCES), selected: acc.desktop_app ? 1 : 0});
        row.add_row(source);

        const dir = new Adw.EntryRow({title: 'Claude Code folder', text: acc.config_dir || '~/.claude'});
        row.add_row(dir);

        const login = this._commandRow('Sign in (once)', loginCommand(acc.config_dir));
        row.add_row(login);

        const refresh = () => {
            row.subtitle = this._describe(acc);
            login.subtitle = loginCommand(acc.config_dir);
            dir.title = acc.desktop_app ? 'Claude Code folder for exact data (optional)' : 'Claude Code folder';
            login.title = acc.desktop_app ? 'Optional: sign in for exact data' : 'Sign in (once)';
        };
        refresh();
        source.connect('notify::selected', () => {
            acc.desktop_app = source.selected === 1;
            if (acc.desktop_app && (!acc.config_dir || acc.config_dir === '~/.claude'))
                acc.config_dir = '~/.claude-desktop';
            dir.text = acc.config_dir;
            refresh();
            this._save();
        });
        dir.connect('changed', () => {
            acc.config_dir = dir.text.trim();
            refresh();
            this._save();
        });

        const actions = new Adw.ActionRow({title: 'Order and removal'});
        const up = new Gtk.Button({
            icon_name: 'go-up-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Move up',
            sensitive: index > 0,
        });
        const down = new Gtk.Button({
            icon_name: 'go-down-symbolic', valign: Gtk.Align.CENTER, tooltip_text: 'Move down',
            sensitive: index < this._cfg.accounts.length - 1,
        });
        const remove = new Gtk.Button({label: 'Remove', valign: Gtk.Align.CENTER});
        for (const b of [up, down])
            b.add_css_class('flat');
        remove.add_css_class('destructive-action');
        up.connect('clicked', () => this._move(index, -1));
        down.connect('clicked', () => this._move(index, 1));
        remove.connect('clicked', () => {
            this._cfg.accounts.splice(index, 1);
            this._save();
            this._fillAccounts();
        });
        actions.add_suffix(up);
        actions.add_suffix(down);
        actions.add_suffix(remove);
        row.add_row(actions);
        return row;
    }

    _move(index, delta) {
        const list = this._cfg.accounts;
        const j = index + delta;
        if (j < 0 || j >= list.length)
            return;
        [list[index], list[j]] = [list[j], list[index]];
        this._save();
        this._fillAccounts();
    }

    async _onDetect() {
        const found = await this._client.detectAccounts();
        const have = new Set(this._cfg.accounts.map(accountKey));
        const fresh = found.filter(a => !have.has(accountKey(a)));
        const taken = new Set(this._cfg.accounts.map(a => a.short));
        for (const a of fresh) {
            let s = a.short;
            for (let n = 2; taken.has(s); n++)
                s = `${a.short.charAt(0)}${n}`;
            a.short = s;
            taken.add(s);
            this._cfg.accounts.push(a);
        }
        if (fresh.length || this._firstRun) {
            this._firstRun = false;
            this._save();
            this._fillAccounts();
        }
        this._toast(fresh.length ? `Added ${fresh.length} account${fresh.length > 1 ? 's' : ''}` : 'No new accounts found');
    }

    _onAdd() {
        const used = new Set(this._cfg.accounts.map(a => a.config_dir));
        let n = 2;
        while (used.has(`~/.claude-account${n}`))
            n++;
        this._cfg.accounts.push({name: `Account ${n}`, short: `${n}`, config_dir: `~/.claude-account${n}`, desktop_app: false, enabled: true});
        this._save();
        this._fillAccounts();
        const row = this._rows[this._rows.length - 1];
        if (row instanceof Adw.ExpanderRow)
            row.expanded = true;
    }

    // ------------------------------------------------------------ display page
    _displayPage() {
        const c = this._cfg;
        const set = (key, value) => {
            c[key] = value;
            this._save();
        };
        const page = new Adw.PreferencesPage({title: 'Display', icon_name: 'preferences-desktop-display-symbolic'});

        const bar = new Adw.PreferencesGroup({title: 'Top bar'});
        bar.add(this._combo('Number shown', 'Which limit each account shows next to its letter', METRICS, c.panel_metric,
            v => set('panel_metric', v)));
        bar.add(this._switch('Time to reset', 'Add a countdown after each percentage', c.panel_show_reset,
            v => set('panel_show_reset', v)));
        page.add(bar);

        const desk = new Adw.PreferencesGroup({title: 'Desktop card'});
        desk.add(this._switch('Show on the desktop', 'A card on the wallpaper, below your windows', c.desktop_widget,
            v => set('desktop_widget', v)));
        desk.add(this._combo('Position', null, POSITIONS, c.desktop_position, v => set('desktop_position', v)));
        page.add(desk);

        const system = new Adw.PreferencesGroup({title: 'This computer'});
        system.add(this._switch('Show RAM, swap and CPU',
            'In the menu and on the desktop card. RAM and swap change colour when programs have to wait for memory, not when they are merely full.',
            c.system_stats === true, v => set('system_stats', v)));
        page.add(system);

        const colors = new Adw.PreferencesGroup({title: 'Colors', description: 'For Claude limits: green below the warning level, orange from it, red from the critical level.'});
        colors.add(this._spin('Warning at', 'Percent used', 1, 100, c.warn_at, v => set('warn_at', v)));
        colors.add(this._spin('Critical at', 'Percent used', 1, 100, c.crit_at, v => set('crit_at', v)));
        page.add(colors);

        const refresh = new Adw.PreferencesGroup({title: 'Refresh'});
        refresh.add(this._spin('Check every', 'Minutes. Below 3 risks being rate-limited by the usage service.', 1, 60,
            Math.round(c.interval_sec / 60), v => set('interval_sec', Math.round(v) * 60)));
        page.add(refresh);
        return page;
    }

    // ------------------------------------------------------------ about page
    _aboutPage() {
        const page = new Adw.PreferencesPage({title: 'About', icon_name: 'help-about-symbolic'});

        const top = new Adw.PreferencesGroup();
        const box = new Gtk.Box({orientation: Gtk.Orientation.VERTICAL, spacing: 6, margin_top: 12, margin_bottom: 6});
        box.append(new Gtk.Image({file: GLib.build_filenamev([this.path, 'icons', 'masu.svg']), pixel_size: 96}));
        const title = new Gtk.Label({label: 'Masu 枡'});
        title.add_css_class('title-1');
        box.append(title);
        const tagline = new Gtk.Label({label: 'Multi-Claude usage tracker'});
        tagline.add_css_class('dim-label');
        box.append(tagline);
        const version = new Gtk.Label({label: `Version ${this.metadata['version-name'] ?? this.metadata.version}`});
        version.add_css_class('caption');
        box.append(version);
        top.add(box);
        page.add(top);

        const links = new Adw.PreferencesGroup();
        const link = (rowTitle, subtitle, uri) => {
            const row = new Adw.ActionRow({title: rowTitle, subtitle, activatable: true});
            row.add_suffix(new Gtk.Image({icon_name: 'adw-external-link-symbolic'}));
            row.connect('activated', () => new Gtk.UriLauncher({uri}).launch(this._window, null, null));
            return row;
        };
        links.add(link('Source code', REPO, REPO));
        links.add(link('Report a problem', 'Opens GitHub issues', `${REPO}/issues`));
        page.add(links);

        const privacy = new Adw.PreferencesGroup({
            title: 'Privacy',
            description: 'Masu runs only on this computer. It reads the login Claude Code keeps on disk, sends it only to api.anthropic.com to ask for your usage, and never writes, refreshes, copies or uploads it. Desktop-app accounts are read from the app’s own local files. No telemetry.',
        });
        page.add(privacy);

        const legal = new Adw.PreferencesGroup({
            title: 'Disclaimer',
            description: 'Unofficial. Not affiliated with or endorsed by Anthropic. “Claude” is a trademark of Anthropic, PBC. Masu uses an undocumented usage endpoint that can change without notice. Licensed under the GNU GPL, version 2 or later.',
        });
        page.add(legal);
        return page;
    }
}
