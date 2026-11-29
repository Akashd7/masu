// SPDX-License-Identifier: GPL-2.0-or-later
// Masu: multi-Claude usage tracker. Top-bar indicator and desktop card.
//
// This extension never reads login tokens. masu_fetch.py (next to this file)
// writes usage numbers to ~/.cache/masu/usage.json and this file renders them.

import GObject from 'gi://GObject';
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import St from 'gi://St';
import Clutter from 'gi://Clutter';

import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';

const SHELL_MAJOR = parseInt(Config.PACKAGE_VERSION.split('.')[0]);
const TICK_SEC = 30;
const DEFAULTS = {
    accounts: [],
    interval_sec: 180,
    panel_metric: 'session',
    panel_show_reset: false,
    desktop_widget: true,
    desktop_position: 'top-right',
    warn_at: 60,
    crit_at: 85,
};

function vbox(params = {}) {
    // St.BoxLayout:vertical was replaced by :orientation in GNOME 48.
    return new St.BoxLayout(SHELL_MAJOR >= 48
        ? {...params, orientation: Clutter.Orientation.VERTICAL}
        : {...params, vertical: true});
}

function readText(path) {
    try {
        const [, bytes] = Gio.File.new_for_path(path).load_contents(null);
        return new TextDecoder().decode(bytes);
    } catch (_e) {
        return null;
    }
}

function parseJson(text) {
    try {
        return text ? JSON.parse(text) : null;
    } catch (_e) {
        return null;
    }
}

function fmtDelta(sec) {
    sec = Math.max(0, Math.floor(sec));
    const d = Math.floor(sec / 86400);
    const h = Math.floor((sec % 86400) / 3600);
    const m = Math.floor((sec % 3600) / 60);
    if (d)
        return `${d}d ${h}h`;
    return h ? `${h}h ${m}m` : `${m}m`;
}

function wrapLabel(text, styleClass) {
    const label = new St.Label({text, style_class: styleClass});
    label.clutter_text.line_wrap = true;
    return label;
}

const Indicator = GObject.registerClass(
class MasuIndicator extends PanelMenu.Button {
    _init(ext) {
        super._init(0.5, 'Masu', false);

        const box = new St.BoxLayout({style_class: 'masu-panel-box', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(new St.Icon({
            gicon: Gio.icon_new_for_string(`${ext.path}/icons/masu-symbolic.svg`),
            style_class: 'system-status-icon masu-panel-icon',
        }));
        this.labels = new St.BoxLayout({style_class: 'masu-panel-labels', y_align: Clutter.ActorAlign.CENTER});
        box.add_child(this.labels);
        this.add_child(box);

        this.section = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this.section);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this.status = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this.status.label.add_style_class_name('masu-dim');
        this.menu.addMenuItem(this.status);

        const refresh = new PopupMenu.PopupMenuItem('Refresh now');
        refresh.connect('activate', () => ext.fetchNow(true));
        this.menu.addMenuItem(refresh);

        this.deskSwitch = new PopupMenu.PopupSwitchMenuItem('Show on desktop', true);
        this.deskSwitch.connect('toggled', (_item, state) => ext.setConfigValue('desktop_widget', state));
        this.menu.addMenuItem(this.deskSwitch);

        const prefs = new PopupMenu.PopupMenuItem('Settings');
        prefs.connect('activate', () => ext.openPreferences());
        this.menu.addMenuItem(prefs);
    }
});

export default class MasuExtension extends Extension {
    enable() {
        this._alive = true;
        this._cfg = {...DEFAULTS};
        this._cfgRaw = null;
        this._raw = null;
        this._data = null;
        this._ticks = [];
        this._fetching = false;
        this._pendingForce = null;
        this._lastFetch = 0;
        this._interval = DEFAULTS.interval_sec;
        this._sources = new Set();
        this._cancellable = new Gio.Cancellable();
        this._ifaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});

        const cfgDir = GLib.build_filenamev([GLib.get_user_config_dir(), 'masu']);
        const cacheDir = GLib.build_filenamev([GLib.get_user_cache_dir(), 'masu']);
        GLib.mkdir_with_parents(cfgDir, 0o755);
        GLib.mkdir_with_parents(cacheDir, 0o755);
        this._cfgPath = GLib.build_filenamev([cfgDir, 'config.json']);
        this._dataPath = GLib.build_filenamev([cacheDir, 'usage.json']);
        this._python = GLib.find_program_in_path('python3') || '/usr/bin/python3';
        this._fetcher = GLib.build_filenamev([this.path, 'masu_fetch.py']);

        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');

        this._desk = vbox({style_class: 'masu-desk', reactive: false});
        Main.layoutManager._backgroundGroup.add_child(this._desk);
        this._desk.connect('notify::size', () => this._placeDesk());
        this._monId = Main.layoutManager.connect('monitors-changed', () => this._placeDesk());
        this._waId = global.display.connect('workareas-changed', () => this._placeDesk());
        this._clockId = this._ifaceSettings.connect('changed::clock-format', () => this._rebuild());

        this._cfgMonitor = this._monitor(this._cfgPath, () => this._onConfigChanged());
        this._dataMonitor = this._monitor(this._dataPath, () => this._reload());

        this._loadConfig();
        this._reload(true);
        this._later(1, () => this.fetchNow(false));
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_SEC, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
        this._armFetchTimer();
    }

    disable() {
        this._alive = false;
        this._cancellable.cancel();
        for (const id of [this._tickId, this._fetchId, ...this._sources])
            if (id)
                GLib.source_remove(id);
        this._sources.clear();
        this._tickId = this._fetchId = 0;
        for (const m of [this._cfgMonitor, this._dataMonitor])
            m?.cancel();
        this._cfgMonitor = this._dataMonitor = null;
        if (this._monId)
            Main.layoutManager.disconnect(this._monId);
        if (this._waId)
            global.display.disconnect(this._waId);
        if (this._clockId)
            this._ifaceSettings.disconnect(this._clockId);
        this._monId = this._waId = this._clockId = 0;
        this._desk?.destroy();
        this._desk = null;
        this._indicator?.destroy();
        this._indicator = null;
        this._ifaceSettings = null;
        this._ticks = [];
        this._data = null;
    }

    // ------------------------------------------------------------ plumbing
    _later(seconds, fn) {
        const id = GLib.timeout_add(GLib.PRIORITY_DEFAULT, Math.round(seconds * 1000), () => {
            this._sources.delete(id);
            fn();
            return GLib.SOURCE_REMOVE;
        });
        this._sources.add(id);
        return id;
    }

    _monitor(path, callback) {
        try {
            const monitor = Gio.File.new_for_path(path).monitor_file(Gio.FileMonitorFlags.NONE, null);
            let pending = 0;
            monitor.connect('changed', () => {
                if (pending)
                    return;
                pending = this._later(0.4, () => {
                    pending = 0;
                    if (this._alive)
                        callback();
                });
            });
            return monitor;
        } catch (e) {
            console.warn(`[masu] cannot watch ${path}: ${e}`);
            return null;
        }
    }

    _armFetchTimer() {
        if (this._fetchId)
            GLib.source_remove(this._fetchId);
        this._fetchId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, this._interval, () => {
            this.fetchNow(false);
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ------------------------------------------------------------ config
    _loadConfig() {
        const raw = readText(this._cfgPath);
        const changed = raw !== this._cfgRaw;
        this._cfgRaw = raw;
        const cfg = parseJson(raw);
        this._cfg = {...DEFAULTS, ...(cfg && typeof cfg === 'object' ? cfg : {})};
        const iv = Math.max(60, Number(this._cfg.interval_sec) || DEFAULTS.interval_sec);
        if (iv !== this._interval) {
            this._interval = iv;
            if (this._fetchId)
                this._armFetchTimer();
        }
        return changed;
    }

    _onConfigChanged() {
        const before = JSON.stringify(this._cfg.accounts);
        if (!this._loadConfig())
            return;
        if (JSON.stringify(this._cfg.accounts) !== before)
            this.fetchNow(true);
        this._rebuild();
    }

    setConfigValue(key, value) {
        const cfg = parseJson(readText(this._cfgPath)) || {...DEFAULTS};
        cfg[key] = value;
        try {
            const bytes = new TextEncoder().encode(`${JSON.stringify(cfg, null, 2)}\n`);
            Gio.File.new_for_path(this._cfgPath).replace_contents(bytes, null, false,
                Gio.FileCreateFlags.REPLACE_DESTINATION, null);
        } catch (e) {
            console.warn(`[masu] cannot save settings: ${e}`);
        }
        this._loadConfig();
        this._rebuild();
    }

    // ------------------------------------------------------------ data
    fetchNow(force) {
        if (!this._alive)
            return;
        if (this._fetching) {
            this._pendingForce = this._pendingForce || force;
            return;
        }
        this._fetching = true;
        this._lastFetch = Date.now() / 1000;
        this._setStatus();
        const argv = [this._python, this._fetcher, '--update'];
        if (force)
            argv.push('--force');
        try {
            const proc = Gio.Subprocess.new(argv, Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE);
            proc.communicate_utf8_async(null, this._cancellable, (p, res) => {
                try {
                    const [, , err] = p.communicate_utf8_finish(res);
                    if (!p.get_successful())
                        console.warn(`[masu] fetcher failed: ${err}`);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        console.warn(`[masu] ${e}`);
                }
                this._fetchDone();
            });
        } catch (e) {
            console.warn(`[masu] cannot start ${this._fetcher}: ${e}`);
            this._fetchDone();
        }
    }

    _fetchDone() {
        this._fetching = false;
        if (!this._alive)
            return;
        this._loadConfig();
        this._reload();
        if (this._pendingForce !== null) {
            const force = this._pendingForce;
            this._pendingForce = null;
            this.fetchNow(force);
        }
    }

    _reload(force = false) {
        const raw = readText(this._dataPath);
        if (!force && raw === this._raw) {
            this._setStatus();
            return;
        }
        this._raw = raw;
        this._data = parseJson(raw);
        this._rebuild();
    }

    _tick() {
        this._updateTicks();
        // An exact reset time just passed: fetch the new window (at most once a minute).
        const now = Date.now() / 1000;
        const passed = this._ticks.some(t => t.lim && !t.lim.approx && t.lim.resets_at && t.lim.resets_at < now - 5);
        if (passed && now - this._lastFetch > 60)
            this.fetchNow(true);
        this._setStatus();
    }

    // ------------------------------------------------------------ formatting
    _level(p) {
        if (p >= Number(this._cfg.crit_at))
            return 'crit';
        return p >= Number(this._cfg.warn_at) ? 'warn' : 'ok';
    }

    _fmtWhen(epoch, withDay = true) {
        const dt = GLib.DateTime.new_from_unix_local(epoch);
        const now = GLib.DateTime.new_now_local();
        const h12 = this._ifaceSettings?.get_string('clock-format') === '12h';
        const time = dt.format(h12 ? '%-l:%M %p' : '%H:%M');
        const today = dt.get_year() === now.get_year() && dt.get_day_of_year() === now.get_day_of_year();
        return today || !withDay ? time : `${dt.format('%a')} ${time}`;
    }

    _resetText(lim) {
        const at = lim.resets_at;
        if (!at)
            return lim.approx ? 'reset time unknown' : '';
        const left = at - Date.now() / 1000;
        if (left <= 0)
            return lim.approx ? 'reset due, waiting for the desktop app' : 'reset, refreshing…';
        if (!lim.approx)
            return `resets ${this._fmtWhen(at)}  ·  in ${fmtDelta(left)}`;
        const from = lim.resets_from || at;
        const when = at - from > 20 * 60 ? `${this._fmtWhen(from)}–${this._fmtWhen(at, false)}` : this._fmtWhen(at);
        return `resets ~${when} (est.)  ·  in ≤ ${fmtDelta(left)}`;
    }

    _updateTicks() {
        for (const t of this._ticks)
            t.label.text = t.text();
    }

    _setStatus() {
        if (!this._indicator)
            return;
        let s;
        if (this._fetching)
            s = 'Refreshing…';
        else if (this._data?.updated_at)
            s = `Updated ${this._fmtWhen(this._data.updated_at)}  ·  every ${Math.round(this._interval / 60)} min`;
        else
            s = 'No data yet';
        if (this._data?.demo)
            s += '  ·  demo data';
        this._indicator.status.label.text = s;
    }

    _panelLimit(acc) {
        const limits = acc.limits || [];
        const highest = () => limits.reduce((a, l) => (!a || l.percent > a.percent ? l : a), null);
        const metric = this._cfg.panel_metric;
        if (metric === 'highest')
            return highest();
        const keys = metric === 'weekly' ? ['weekly_all', 'seven_day'] : ['session', 'five_hour'];
        return limits.find(l => keys.includes(l.key)) || highest();
    }

    // ------------------------------------------------------------ views
    _bar(pct, width) {
        const track = new St.Widget({style_class: 'masu-bar', style: `width: ${width}px;`, x_align: Clutter.ActorAlign.START});
        const w = Math.max(0, Math.min(width, Math.round(width * pct / 100)));
        track.add_child(new St.Widget({style_class: `masu-bar-fill masu-${this._level(pct)}`, style: `width: ${w}px;`}));
        return track;
    }

    _accountBox(acc, width) {
        const box = vbox({style_class: 'masu-acct', style: `width: ${width}px;`});

        const head = new St.BoxLayout({style_class: 'masu-acct-head'});
        head.add_child(new St.Label({text: acc.name, style_class: 'masu-acct-name', y_align: Clutter.ActorAlign.END}));
        if (acc.plan)
            head.add_child(new St.Label({text: acc.plan, style_class: 'masu-plan', y_align: Clutter.ActorAlign.CENTER}));
        box.add_child(head);

        if (acc.email) {
            box.add_child(new St.Label({text: acc.email, style_class: 'masu-dim'}));
        } else if (acc.source === 'desktop' && acc.fetched_at && !acc.error) {
            box.add_child(new St.Label({
                text: `from the Claude desktop app · ${this._fmtWhen(acc.fetched_at)}`,
                style_class: 'masu-dim',
            }));
        }

        if (acc.logged_in === false) {
            if (acc.desktop_app) {
                box.add_child(wrapLabel(acc.error || 'No data from the Claude desktop app yet', 'masu-err'));
                return box;
            }
            box.add_child(wrapLabel('Not signed in. Run in a terminal:', 'masu-err'));
            const cmd = acc.config_dir === '~/.claude'
                ? 'claude auth login'
                : `CLAUDE_CONFIG_DIR=${acc.config_dir} claude auth login`;
            box.add_child(wrapLabel(cmd, 'masu-dim masu-mono'));
            return box;
        }
        if (acc.error)
            box.add_child(wrapLabel(acc.stale && acc.source !== 'desktop' ? `${acc.error} · cached` : acc.error, 'masu-err'));

        for (const l of acc.limits || []) {
            const row = vbox({style_class: 'masu-limit'});
            const top = new St.BoxLayout();
            top.add_child(new St.Label({text: l.label, style_class: 'masu-limit-label', x_expand: true}));
            top.add_child(new St.Label({
                text: `${Math.round(l.percent)}%`,
                style_class: `masu-pct masu-${this._level(l.percent)}-text`,
            }));
            row.add_child(top);
            row.add_child(this._bar(l.percent, width));
            const reset = new St.Label({text: this._resetText(l), style_class: 'masu-dim'});
            this._ticks.push({label: reset, lim: l, text: () => this._resetText(l)});
            row.add_child(reset);
            box.add_child(row);
        }
        const x = acc.extra;
        if (x) {
            const lim = x.limit !== null && x.limit !== undefined ? ` / ${x.limit.toFixed(2)}` : '';
            box.add_child(new St.Label({text: `Extra usage: ${x.used.toFixed(2)}${lim} ${x.currency}`, style_class: 'masu-dim'}));
        }
        return box;
    }

    _emptyBox(width) {
        const box = vbox({style_class: 'masu-acct', style: `width: ${width}px;`});
        box.add_child(new St.Label({text: 'No Claude accounts yet', style_class: 'masu-acct-name'}));
        box.add_child(wrapLabel('Sign in with Claude Code or open the Claude desktop app, then press Detect in Masu settings.', 'masu-dim'));
        return box;
    }

    _rebuild() {
        if (!this._indicator)
            return;
        this._ticks = [];
        const accounts = this._data?.accounts || [];

        // top bar
        const labels = this._indicator.labels;
        labels.destroy_all_children();
        if (!accounts.length)
            labels.add_child(new St.Label({text: this._data ? '–' : '…', style_class: 'masu-panel-pct masu-dim-text'}));
        for (const acc of accounts) {
            const short = acc.short || (acc.name || '?').charAt(0).toUpperCase();
            const lim = this._panelLimit(acc);
            let cls, text;
            if (acc.logged_in === false || !lim) {
                text = () => `${short} –`;
                cls = 'masu-dim-text';
            } else {
                text = () => {
                    let t = `${short} ${Math.round(lim.percent)}%`;
                    const left = lim.resets_at ? lim.resets_at - Date.now() / 1000 : 0;
                    if (this._cfg.panel_show_reset && left > 0)
                        t += ` ${lim.approx ? '~' : ''}${fmtDelta(left)}`;
                    return t;
                };
                cls = `masu-${this._level(lim.percent)}-text${acc.stale ? ' masu-stale' : ''}`;
            }
            const label = new St.Label({text: text(), style_class: `masu-panel-pct ${cls}`, y_align: Clutter.ActorAlign.CENTER});
            this._ticks.push({label, text});
            labels.add_child(label);
        }

        // dropdown
        const section = this._indicator.section;
        section.removeAll();
        const add = actor => {
            const item = new PopupMenu.PopupBaseMenuItem({activate: false, hover: false, can_focus: false});
            item.add_child(actor);
            section.addMenuItem(item);
        };
        if (!accounts.length)
            add(this._emptyBox(280));
        accounts.forEach((acc, i) => {
            if (i > 0)
                section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            add(this._accountBox(acc, 280));
        });

        // desktop card
        const showDesk = this._cfg.desktop_widget !== false;
        this._indicator.deskSwitch.setToggleState(showDesk);
        this._desk.destroy_all_children();
        const head = new St.BoxLayout({style_class: 'masu-desk-head'});
        head.add_child(new St.Icon({
            gicon: Gio.icon_new_for_string(`${this.path}/icons/masu.svg`),
            style_class: 'masu-desk-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        head.add_child(new St.Label({text: 'Claude usage', style_class: 'masu-desk-title', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
        if (this._data?.updated_at)
            head.add_child(new St.Label({text: this._fmtWhen(this._data.updated_at), style_class: 'masu-dim', y_align: Clutter.ActorAlign.CENTER}));
        this._desk.add_child(head);
        if (!accounts.length)
            this._desk.add_child(this._emptyBox(250));
        for (const acc of accounts)
            this._desk.add_child(this._accountBox(acc, 250));
        this._desk.visible = showDesk;
        this._setStatus();
        this._placeDesk();
    }

    _placeDesk() {
        if (!this._desk)
            return;
        const lm = Main.layoutManager;
        const bg = lm._backgroundGroup;
        if (this._desk.get_parent() === bg)
            bg.set_child_above_sibling(this._desk, null); // background actors get recreated on top
        if (lm.primaryIndex < 0)
            return;
        const wa = lm.getWorkAreaForMonitor(lm.primaryIndex);
        const margin = 28 * St.ThemeContext.get_for_stage(global.stage).scale_factor;
        const [, w] = this._desk.get_preferred_width(-1);
        const [, h] = this._desk.get_preferred_height(w);
        const pos = this._cfg.desktop_position || 'top-right';
        const x = pos.endsWith('left') ? wa.x + margin : wa.x + wa.width - w - margin;
        const y = pos.startsWith('bottom') ? wa.y + wa.height - h - margin : wa.y + margin;
        this._desk.set_position(Math.round(x), Math.round(y));
    }
}
