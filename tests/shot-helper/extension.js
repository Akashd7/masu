// SPDX-License-Identifier: GPL-2.0-or-later
// Test-only helper for tests/headless-test.sh.
import GLib from 'gi://GLib';
import Gio from 'gi://Gio';
import Shell from 'gi://Shell';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as Config from 'resource:///org/gnome/shell/misc/config.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const OUT = GLib.getenv('SHOT_DIR');
const UUID = GLib.getenv('SHOT_UUID');
const PREFS = GLib.getenv('SHOT_PREFS') === '1';

function write(name, text) {
    Gio.File.new_for_path(`${OUT}/${name}`).replace_contents(new TextEncoder().encode(text), null, false,
        Gio.FileCreateFlags.REPLACE_DESTINATION, null);
}

function sleep(seconds) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, seconds * 1000, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

function shot(name) {
    return new Promise(resolve => {
        const stream = Gio.File.new_for_path(`${OUT}/${name}.png`).replace(null, false, Gio.FileCreateFlags.NONE, null);
        new Shell.Screenshot().screenshot(false, stream, (obj, res) => {
            try {
                obj.screenshot_finish(res);
            } catch (e) {
                console.error(`SHOT screenshot failed: ${e}`);
            }
            stream.close(null);
            resolve();
        });
    });
}

export default class ShotHelper extends Extension {
    enable() {
        this._run().catch(e => {
            console.error(`SHOT helper failed: ${e}\n${e.stack}`);
            write('done', 'error');
        });
    }

    async _run() {
        await sleep(4);
        Main.overview.hide();
        await sleep(12);
        await shot('desktop');

        const ext = Main.extensionManager.lookup(UUID);
        const ind = Main.panel.statusArea[UUID];
        const result = {
            shell: Config.PACKAGE_VERSION,
            state: ext?.state ?? null,
            error: ext?.error ? String(ext.error) : null,
            indicator: Boolean(ind),
            labels: ind?.labels?.get_children().map(l => l.text) ?? [],
        };
        // The optional "This computer" block: its latest reading and what its views show.
        const masu = ext?.stateObj;
        if (masu?._cfg?.system_stats === true) {
            result.system = {
                reading: masu._sys,
                blocks: masu._sysViews.length,
                ram_labels: masu._sysViews.map(v => v.ram.pct.text),
            };
        }
        console.log(`SHOT result ${JSON.stringify(result)}`);
        if (ind) {
            ind.menu.open(false);
            await sleep(2);
            await shot('menu');
            // A long account list must scroll instead of pushing the last rows off the screen.
            const monitor = Main.layoutManager.primaryMonitor;
            const rows = ind.menu.box.get_children();
            const last = rows[rows.length - 1];
            const adjustment = ind.scroll.vadjustment ?? ind.scroll.vscroll?.adjustment;
            result.menu = {
                screen_bottom: monitor.y + monitor.height,
                last_row_bottom: Math.round(last.get_transformed_position()[1] + last.height),
                list_height: Math.round(ind.section.actor.get_preferred_height(-1)[1]),
                list_shown: Math.round(ind.scroll.height),
                can_scroll: adjustment ? Math.round(adjustment.upper - adjustment.page_size) : null,
            };
            if (masu && adjustment && result.menu.can_scroll > 0) {
                const items = ind.section.actor.get_children();
                masu._reveal(items[items.length - 1]);
                result.menu.scrolled_to_end = Math.round(adjustment.value) === result.menu.can_scroll;
                await sleep(1);
                await shot('menu-end');
            }
            ind.menu.close(false);
        }
        if (PREFS) {
            try {
                result.has_prefs = Boolean(ext?.hasPrefs);
                // No gnome-session here, so D-Bus-activated apps would not know the Wayland display.
                const env = {
                    WAYLAND_DISPLAY: GLib.getenv('WAYLAND_DISPLAY') || 'masu-test-0',
                    XDG_RUNTIME_DIR: GLib.getenv('XDG_RUNTIME_DIR'),
                    XDG_CONFIG_HOME: GLib.getenv('XDG_CONFIG_HOME'),
                    XDG_DATA_HOME: GLib.getenv('XDG_DATA_HOME'),
                    XDG_CACHE_HOME: GLib.getenv('XDG_CACHE_HOME'),
                    GSETTINGS_BACKEND: GLib.getenv('GSETTINGS_BACKEND'),
                    MASU_DEMO: GLib.getenv('MASU_DEMO') || '',
                };
                Gio.DBus.session.call_sync('org.freedesktop.DBus', '/org/freedesktop/DBus', 'org.freedesktop.DBus',
                    'UpdateActivationEnvironment', new GLib.Variant('(a{ss})', [env]), null,
                    Gio.DBusCallFlags.NONE, -1, null);
                // Same call ExtensionManager.openExtensionPrefs makes, but with a callback so errors surface.
                result.prefs_reply = await new Promise(resolve => Gio.DBus.session.call(
                    'org.gnome.Shell.Extensions', '/org/gnome/Shell/Extensions', 'org.gnome.Shell.Extensions',
                    'OpenExtensionPrefs', new GLib.Variant('(ssa{sv})', [UUID, '', {}]), null,
                    Gio.DBusCallFlags.NONE, 20000, null, (conn, res) => {
                        try {
                            conn.call_finish(res);
                            resolve('ok');
                        } catch (e) {
                            resolve(String(e));
                        }
                    }));
            } catch (e) {
                result.prefs_error = String(e);
            }
            await sleep(12);
            const titles = global.display.list_all_windows().map(w => w.get_title());
            result.windows = titles;
            result.prefs_window = titles.some(t => t && /masu/i.test(t));
            await shot('prefs');
        }
        write('result.json', JSON.stringify(result, null, 2));
        write('done', 'ok');
    }

    disable() {}
}
