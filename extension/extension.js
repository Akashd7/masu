// SPDX-License-Identifier: GPL-2.0-or-later
// Masu: multi-Claude usage tracker. Top-bar indicator and desktop card.
// Data collection lives in lib/usage.js; this file schedules it and draws it.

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

import {DEFAULTS, MasuClient, fmtDelta, readFile} from './lib/usage.js';
import {HermesLink} from './lib/hermes.js';
import {SystemMeter, fmtOf, memoryNote} from './lib/system.js';

const SHELL_MAJOR = parseInt(Config.PACKAGE_VERSION.split('.')[0]);
const TICK_SEC = 30;
const SYSTEM_SEC = 5; // how often "This computer" is read while it is on screen

function vbox(params = {}) {
    // St.BoxLayout:vertical was replaced by :orientation in GNOME 48.
    return new St.BoxLayout(SHELL_MAJOR >= 48
        ? {...params, orientation: Clutter.Orientation.VERTICAL}
        : {...params, vertical: true});
}

function parseJson(text) {
    try {
        return text ? JSON.parse(text) : null;
    } catch {
        return null;
    }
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
        // Several accounts can be taller than the screen. The list scrolls, so the rows
        // under it (Refresh now, Settings) always stay on screen.
        this.scroll = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
        });
        this.menu.box.replace_child(this.section.actor, this.scroll);
        this.scroll.set_child(this.section.actor);
        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        this.status = new PopupMenu.PopupMenuItem('', {reactive: false, can_focus: false});
        this.status.label.add_style_class_name('masu-dim');
        this.menu.addMenuItem(this.status);

        const refresh = new PopupMenu.PopupMenuItem('Refresh now');
        refresh.connect('activate', () => ext.fetchNow(true).catch(e => ext._logError(e)));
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
        this._ifaceSettings = new Gio.Settings({schema_id: 'org.gnome.desktop.interface'});
        this._client = new MasuClient();
        this._cfgPath = this._client.paths.config;
        this._dataPath = this._client.paths.cache;
        this._hermes = new HermesLink(this._client.paths.home);
        this._hermesDir = null; // Claude Code folder Hermes Agent uses (absolute), null if unknown
        this._hermesBusy = null; // key of the account being switched to
        this._hermesReading = false;
        this._hermesMonitor = null;
        this._system = null; // SystemMeter, only while "This computer" is switched on
        this._sys = null; // its latest reading
        this._sysViews = []; // the block's widgets in the menu and on the card, updated in place
        this._sysId = 0;
        this._sysReading = false;
        // The folders must exist for the file monitors to work.
        GLib.mkdir_with_parents(GLib.path_get_dirname(this._cfgPath), 0o755);
        GLib.mkdir_with_parents(GLib.path_get_dirname(this._dataPath), 0o755);

        this._indicator = new Indicator(this);
        Main.panel.addToStatusArea(this.uuid, this._indicator, 0, 'right');
        this._indicator.menu.connect('open-state-changed', () => this._syncSystem());

        this._desk = vbox({style_class: 'masu-desk', reactive: false});
        Main.layoutManager._backgroundGroup.add_child(this._desk);
        this._desk.connect('notify::size', () => this._placeDesk());
        this._monId = Main.layoutManager.connect('monitors-changed', () => this._placeDesk());
        this._waId = global.display.connect('workareas-changed', () => this._placeDesk());
        this._clockId = this._ifaceSettings.connect('changed::clock-format', () => this._rebuild());

        this._cfgMonitor = this._monitor(this._cfgPath, () => this._onConfigChanged());
        this._dataMonitor = this._monitor(this._dataPath, () => this._reload());

        this._start().catch(e => this._logError(e));
        this._tickId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, TICK_SEC, () => {
            this._tick();
            return GLib.SOURCE_CONTINUE;
        });
        this._armFetchTimer();
    }

    disable() {
        this._alive = false;
        this._client.destroy();
        this._client = null;
        this._hermes.destroy();
        this._hermes = null;
        this._hermesMonitor?.cancel();
        this._hermesMonitor = null;
        this._system?.destroy();
        this._system = null;
        this._sys = null;
        this._sysViews = [];
        for (const id of [this._tickId, this._fetchId, this._sysId, ...this._sources]) {
            if (id)
                GLib.source_remove(id);
        }
        this._sources.clear();
        this._tickId = this._fetchId = this._sysId = 0;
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

    async _start() {
        await this._loadConfig();
        this._syncHermes();
        this._syncSystem();
        await this._reload(true);
        await this.fetchNow(false);
    }

    _logError(e) {
        if (!(e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED)))
            console.warn(`[masu] ${e}`);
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
                        callback().catch(e => this._logError(e));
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
            this.fetchNow(false).catch(e => this._logError(e));
            return GLib.SOURCE_CONTINUE;
        });
    }

    // ------------------------------------------------------------ config
    async _loadConfig() {
        const raw = await readFile(this._cfgPath, this._client.cancellable);
        if (!this._alive)
            return false;
        const changed = raw !== this._cfgRaw;
        this._cfgRaw = raw;
        const cfg = parseJson(raw);
        this._cfg = {...DEFAULTS, ...cfg && typeof cfg === 'object' ? cfg : {}};
        const iv = Math.max(60, Number(this._cfg.interval_sec) || DEFAULTS.interval_sec);
        if (iv !== this._interval) {
            this._interval = iv;
            if (this._fetchId)
                this._armFetchTimer();
        }
        return changed;
    }

    async _onConfigChanged() {
        const before = JSON.stringify(this._cfg.accounts);
        if (!await this._loadConfig())
            return;
        this._syncHermes();
        this._syncSystem();
        this._rebuild();
        if (JSON.stringify(this._cfg.accounts) !== before)
            await this.fetchNow(true);
    }

    async setConfigValue(key, value) {
        try {
            const cfg = await this._client.loadConfig();
            cfg[key] = value;
            await this._client.saveConfig(cfg);
            await this._loadConfig();
            this._syncSystem();
            this._rebuild();
        } catch (e) {
            this._logError(e);
        }
    }

    // ------------------------------------------------------------ Hermes Agent
    _hermesOn() {
        return this._cfg.hermes_integration === true && Boolean(this._hermes?.command());
    }

    _syncHermes() {
        if (!this._hermesOn()) {
            this._hermesMonitor?.cancel();
            this._hermesMonitor = null;
            this._hermesDir = null;
            return;
        }
        if (this._hermesMonitor)
            return;
        // `hermes config get` takes a few seconds, so read it again only when Hermes' config changes.
        this._hermesMonitor = this._monitor(this._hermes.configPath, () => this._readHermes());
        this._readHermes().catch(e => this._logError(e));
    }

    async _readHermes() {
        if (this._hermesReading || !this._hermesOn())
            return;
        this._hermesReading = true;
        let dir = null;
        try {
            dir = await this._hermes.current();
        } catch (e) {
            this._logError(e);
        } finally {
            this._hermesReading = false;
        }
        if (this._alive && dir !== this._hermesDir) {
            this._hermesDir = dir;
            this._rebuild();
        }
    }

    _hermesEligible(acc) {
        return this._hermesOn() && !acc.desktop_app && acc.source !== 'desktop' && acc.logged_in !== false;
    }

    _isHermes(acc) {
        return this._hermesDir !== null && this._hermesEligible(acc) &&
            this._hermes.normalize(acc.config_dir) === this._hermesDir;
    }

    async _useInHermes(acc) {
        this._hermesBusy = acc.key;
        this._rebuild();
        try {
            this._hermesDir = await this._hermes.use(acc.config_dir);
            Main.notify(`Hermes Agent now uses ${acc.name}`, `${acc.config_dir}. Applies from its next message.`);
        } catch (e) {
            this._logError(e);
            if (this._alive)
                Main.notify('Masu could not switch Hermes Agent', e.message ?? String(e));
        } finally {
            this._hermesBusy = null;
        }
        if (this._alive)
            this._rebuild();
    }

    _hermesItem(acc) {
        if (this._hermesBusy === acc.key) {
            const item = new PopupMenu.PopupMenuItem('Switching Hermes Agent…', {reactive: false, can_focus: false});
            item.label.add_style_class_name('masu-dim');
            return item;
        }
        if (this._isHermes(acc)) {
            const item = new PopupMenu.PopupBaseMenuItem({activate: false, hover: false, can_focus: false});
            item.add_child(new St.Label({text: '◆  Hermes Agent uses this account', style_class: 'masu-hermes-text'}));
            return item;
        }
        const item = new PopupMenu.PopupMenuItem('Use in Hermes Agent');
        item.sensitive = this._hermesBusy === null;
        item.connect('activate', () => this._useInHermes(acc).catch(e => this._logError(e)));
        item.connect('key-focus-in', () => this._reveal(item));
        return item;
    }

    // Scroll a row that got keyboard focus into the visible part of a long menu.
    _reveal(actor) {
        const scroll = this._indicator?.scroll;
        const adjustment = scroll?.vadjustment ?? scroll?.vscroll?.adjustment;
        if (!adjustment)
            return;
        const [, top] = scroll.get_transformed_position();
        const [, y] = actor.get_transformed_position();
        const below = y + actor.height - (top + scroll.height);
        if (y < top)
            adjustment.value -= top - y;
        else if (below > 0)
            adjustment.value += below;
    }

    // ------------------------------------------------------------ this computer
    _systemOn() {
        return this._cfg.system_stats === true;
    }

    // Reads happen only while the block can be seen: on the desktop card, or in the open menu.
    _syncSystem() {
        if (!this._alive)
            return;
        const visible = this._systemOn() && (this._cfg.desktop_widget !== false || this._indicator?.menu.isOpen);
        if (visible && !this._sysId) {
            this._system ??= new SystemMeter();
            this._readSystem();
            this._later(2, () => this._readSystem()); // CPU use needs two readings
            this._sysId = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, SYSTEM_SEC, () => {
                this._readSystem();
                return GLib.SOURCE_CONTINUE;
            });
        } else if (!visible && this._sysId) {
            GLib.source_remove(this._sysId);
            this._sysId = 0;
        }
        if (!this._systemOn() && this._system) {
            this._system.destroy();
            this._system = null;
            this._sys = null;
        }
    }

    _readSystem() {
        const meter = this._system;
        if (!meter || this._sysReading)
            return;
        this._sysReading = true;
        meter.read().then(reading => {
            if (this._alive && this._system === meter) {
                this._sys = reading;
                this._updateSystem();
            }
        }).catch(e => this._logError(e)).finally(() => {
            this._sysReading = false;
        });
    }

    _systemRow(title, width) {
        const row = vbox({style_class: 'masu-limit'});
        const top = new St.BoxLayout();
        top.add_child(new St.Label({text: title, style_class: 'masu-limit-label', x_expand: true}));
        const pct = new St.Label({style_class: 'masu-pct masu-dim-text'});
        top.add_child(pct);
        row.add_child(top);
        const track = new St.Widget({style_class: 'masu-bar', style: `width: ${width}px;`, x_align: Clutter.ActorAlign.START});
        const fill = new St.Widget({style_class: 'masu-bar-fill'});
        track.add_child(fill);
        row.add_child(track);
        const detail = new St.Label({style_class: 'masu-dim'});
        row.add_child(detail);
        return {row, pct, fill, detail};
    }

    _systemBox(width) {
        const box = vbox({style_class: 'masu-acct', style: `width: ${width}px;`});
        box.add_child(new St.Label({text: 'This computer', style_class: 'masu-acct-name'}));
        const view = {width, ram: this._systemRow('RAM', width), swap: this._systemRow('Swap', width), cpu: this._systemRow('CPU', width)};
        view.note = wrapLabel('', 'masu-err');
        for (const part of [view.ram, view.swap, view.cpu])
            box.add_child(part.row);
        box.add_child(view.note);
        this._sysViews.push(view);
        return box;
    }

    _setSystemRow(part, width, reading, level, detail) {
        const known = Boolean(reading);
        const percent = known ? reading.percent : 0;
        part.pct.text = known ? `${Math.round(percent)}%` : '…';
        part.pct.style_class = known ? `masu-pct masu-${level}-text` : 'masu-pct masu-dim-text';
        part.fill.style_class = `masu-bar-fill masu-${level}`;
        part.fill.style = `width: ${Math.max(0, Math.min(width, Math.round(width * percent / 100)))}px;`;
        part.detail.text = detail;
        part.detail.visible = detail !== '';
    }

    _updateSystem() {
        const s = this._sys;
        const level = s?.memory?.level ?? 'ok';
        const note = memoryNote(s?.memory);
        for (const view of this._sysViews) {
            this._setSystemRow(view.ram, view.width, s?.ram, level, s?.ram ? fmtOf(s.ram.used, s.ram.total) : '');
            view.swap.row.visible = !s || Boolean(s.swap); // a computer without swap gets no swap line
            this._setSystemRow(view.swap, view.width, s?.swap, level, s?.swap ? fmtOf(s.swap.used, s.swap.total) : '');
            this._setSystemRow(view.cpu, view.width, s?.cpu, s?.cpu?.level ?? 'ok', '');
            view.note.text = note;
            view.note.visible = note !== '';
        }
    }

    // ------------------------------------------------------------ data
    async fetchNow(force) {
        if (!this._alive)
            return;
        if (this._fetching) {
            this._pendingForce = this._pendingForce || force;
            return;
        }
        this._fetching = true;
        this._lastFetch = Date.now() / 1000;
        this._setStatus();
        try {
            const {text} = await this._client.collect({force});
            if (this._alive) {
                await this._loadConfig();
                this._applyData(text);
            }
        } catch (e) {
            this._logError(e);
        } finally {
            this._fetching = false;
        }
        if (!this._alive)
            return;
        this._setStatus();
        if (this._pendingForce !== null) {
            const again = this._pendingForce;
            this._pendingForce = null;
            await this.fetchNow(again);
        }
    }

    async _reload(force = false) {
        const raw = await readFile(this._dataPath, this._client.cancellable);
        if (!this._alive)
            return;
        if (!force && raw === this._raw) {
            this._setStatus();
            return;
        }
        this._applyData(raw);
    }

    _applyData(raw) {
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
            this.fetchNow(true).catch(e => this._logError(e));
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

    _errorText(acc) {
        let text = acc.error;
        if (acc.error_at)
            text += ` ${this._fmtWhen(acc.error_at)}`;
        if (acc.stale && acc.source !== 'desktop')
            text += ' · cached';
        return text;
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
        const highest = () => limits.reduce((a, l) => !a || l.percent > a.percent ? l : a, null);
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

        const hermes = this._isHermes(acc);
        if (acc.email || hermes) {
            const line = new St.BoxLayout({style_class: 'masu-acct-head'});
            line.add_child(new St.Label({text: acc.email || '', style_class: 'masu-dim', x_expand: true, y_align: Clutter.ActorAlign.CENTER}));
            if (hermes)
                line.add_child(new St.Label({text: '◆ Hermes', style_class: 'masu-hermes-pill', y_align: Clutter.ActorAlign.CENTER}));
            box.add_child(line);
        } else if (acc.source === 'desktop' && acc.fetched_at && !acc.error) {
            box.add_child(new St.Label({
                text: `from the Claude desktop app · ${this._fmtWhen(acc.fetched_at)}`,
                style_class: 'masu-dim',
            }));
        }

        if (acc.logged_in === false) {
            if (acc.desktop_app) {
                box.add_child(wrapLabel(acc.error ? this._errorText(acc) : 'No data from the Claude desktop app yet', 'masu-err'));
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
            box.add_child(wrapLabel(this._errorText(acc), 'masu-err'));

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
        this._sysViews = [];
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
            if (this._isHermes(acc)) {
                const pair = new St.BoxLayout({style_class: 'masu-panel-pair', y_align: Clutter.ActorAlign.CENTER});
                pair.add_child(label);
                pair.add_child(new St.Label({text: '◆', style_class: 'masu-hermes-mark', y_align: Clutter.ActorAlign.CENTER}));
                labels.add_child(pair);
            } else {
                labels.add_child(label);
            }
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
            if (this._hermesEligible(acc))
                section.addMenuItem(this._hermesItem(acc));
        });
        if (this._systemOn()) {
            section.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());
            add(this._systemBox(280));
        }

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
        if (this._systemOn())
            this._desk.add_child(this._systemBox(250));
        this._updateSystem();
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
