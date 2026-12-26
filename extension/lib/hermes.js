// SPDX-License-Identifier: GPL-2.0-or-later
// Optional Hermes Agent link: shows which Claude Code login Hermes Agent's Claude
// subscription provider uses, and switches it. Masu only runs `hermes config get`
// and `hermes config set`; it never reads or changes a Claude login for this.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

export const HERMES_KEY = 'plugins.entries.claude-subscription-directsdk-experimental.settings.claude_config_dir';

function isCancelled(e) {
    return e instanceof GLib.Error && e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED);
}

export class HermesLink {
    constructor(home) {
        this._home = home;
        this._procs = new Set();
        this.cancellable = new Gio.Cancellable();
        const hermesHome = GLib.getenv('HERMES_HOME') || GLib.build_filenamev([home, '.hermes']);
        this.configPath = GLib.build_filenamev([hermesHome, 'config.yaml']);
    }

    destroy() {
        this.cancellable.cancel();
        for (const proc of this._procs)
            proc.force_exit();
        this._procs.clear();
    }

    /**
     * The `hermes` command, or null when Hermes Agent is not installed.
     *
     * @returns {string|null} absolute path
     */
    command() {
        const found = GLib.find_program_in_path('hermes');
        if (found)
            return found;
        const local = GLib.build_filenamev([this._home, '.local', 'bin', 'hermes']);
        return GLib.file_test(local, GLib.FileTest.IS_EXECUTABLE) ? local : null;
    }

    _expand(path) {
        if (path === '~')
            return this._home;
        return path.startsWith('~/') ? GLib.build_filenamev([this._home, path.slice(2)]) : path;
    }

    /**
     * Absolute, canonical form of a Claude Code folder.
     *
     * @param {string} dir folder as written in a config ('' means ~/.claude)
     * @returns {string} absolute path
     */
    normalize(dir) {
        return GLib.canonicalize_filename(this._expand(dir || '~/.claude'), null);
    }

    _run(args) {
        const cmd = this.command();
        if (!cmd)
            return Promise.reject(new Error('hermes command not found'));
        const proc = Gio.Subprocess.new([cmd, ...args],
            Gio.SubprocessFlags.STDIN_PIPE | Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_MERGE);
        this._procs.add(proc);
        return new Promise((resolve, reject) => {
            proc.communicate_utf8_async(null, this.cancellable, (p, res) => {
                this._procs.delete(p);
                try {
                    const [, out] = p.communicate_utf8_finish(res);
                    resolve({ok: p.get_successful(), out: (out ?? '').trim()});
                } catch (e) {
                    if (isCancelled(e))
                        p.force_exit();
                    reject(e);
                }
            });
        });
    }

    /**
     * The Claude Code folder Hermes Agent uses now.
     *
     * @returns {Promise<string>} absolute path (~/.claude when the setting is empty or unset)
     */
    async current() {
        const {ok, out} = await this._run(['config', 'get', HERMES_KEY]);
        const last = out.split('\n').pop().trim();
        if (!ok && !out.startsWith('Config key not set'))
            throw new Error(last || 'hermes config get failed');
        return this.normalize(ok ? last : '');
    }

    /**
     * Point Hermes Agent at a Claude Code folder. ~/.claude clears the setting,
     * which is the provider's default login.
     *
     * @param {string} dir Claude Code folder
     * @returns {Promise<string>} the folder now in use (absolute)
     */
    async use(dir) {
        const target = this.normalize(dir);
        const value = target === this.normalize('~/.claude') ? '' : target;
        const {ok, out} = await this._run(['config', 'set', HERMES_KEY, value]);
        if (!ok)
            throw new Error(out.split('\n').pop() || 'hermes config set failed');
        return target;
    }
}
