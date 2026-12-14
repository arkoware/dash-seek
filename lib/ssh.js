// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {normalize, scoreFields} from './fuzzy.js';
import {expandHome, parseSshConfig} from './parsers.js';
import {runInTerminal} from './terminal.js';

// SSH hosts, reached with the "s " prefix.
//
// Only the host aliases are read from ~/.ssh/config and the files it
// includes; ssh itself reads everything else when the connection is made.

const MAX_INCLUDE_DEPTH = 4;
const MAX_FILES = 64;
const MAX_RESULTS = 30;
const MIN_SCORE = 100;

const decoder = new TextDecoder();

function readText(path, cancellable) {
    return new Promise(resolve => {
        Gio.File.new_for_path(path).load_contents_async(cancellable, (file, result) => {
            try {
                const [, bytes] = file.load_contents_finish(result);
                resolve(decoder.decode(bytes));
            } catch {
                resolve(null);
            }
        });
    });
}

// The files an Include pattern stands for. Wildcards are honoured in the
// file name, which is how "Include config.d/*" is normally written.
function expandInclude(pattern, sshDir, home) {
    let path = pattern.startsWith('~') ? expandHome(pattern, home) : pattern;
    if (!path.startsWith('/'))
        path = `${sshDir}/${path}`;

    const name = GLib.path_get_basename(path);
    if (!/[*?[]/.test(name))
        return [path];

    const folder = GLib.path_get_dirname(path);
    const files = [];
    let dir = null;
    try {
        dir = GLib.Dir.open(folder, 0);
        const spec = GLib.PatternSpec.new(name);
        let entry;
        while ((entry = dir.read_name()) !== null) {
            if (spec.match_string(entry))
                files.push(`${folder}/${entry}`);
        }
    } catch {
        // no such folder
    } finally {
        dir?.close();
    }
    return files.sort();
}

export class SshHosts {
    /**
     * @param {Gio.Settings} settings
     * @param {object} history - the pick history
     * @param {Function} onChanged - called when the host list changed
     */
    constructor(settings, history, onChanged) {
        this._settings = settings;
        this._history = history;
        this._onChanged = onChanged;
        this._home = GLib.get_home_dir();
        this._hosts = [];
        this._cancellable = null;
    }

    /** Reads the configuration again; called when the launcher opens. */
    refresh() {
        this._cancellable?.cancel();
        this._cancellable = null;
        if (!this._settings.get_boolean('provider-ssh')) {
            this._hosts = [];
            return;
        }

        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        this._load(cancellable)
            .then(names => {
                if (cancellable.is_cancelled())
                    return;
                const changed = names.join('\n') !==
                    this._hosts.map(host => host.name).join('\n');
                this._hosts = names.map(name => ({
                    name,
                    key: `ssh:${name}`,
                    fields: [{text: normalize(name), weight: 1, fuzzy: true}],
                }));
                if (changed)
                    this._onChanged?.();
            })
            .catch(error => {
                if (!cancellable.is_cancelled())
                    console.warn(`Dash Seek: could not read the SSH hosts: ${error.message}`);
            });
    }

    async _load(cancellable) {
        const sshDir = `${this._home}/.ssh`;
        const hosts = [];
        const seen = new Set();
        let pending = [{path: `${sshDir}/config`, depth: 0}];

        while (pending.length > 0 && seen.size < MAX_FILES) {
            const {path, depth} = pending.shift();
            if (seen.has(path))
                continue;
            seen.add(path);

            // eslint-disable-next-line no-await-in-loop
            const text = await readText(path, cancellable);
            if (cancellable.is_cancelled())
                return [];
            if (text === null)
                continue;

            const parsed = parseSshConfig(text);
            for (const host of parsed.hosts) {
                if (!hosts.includes(host))
                    hosts.push(host);
            }
            if (depth < MAX_INCLUDE_DEPTH) {
                const included = parsed.includes.flatMap(pattern =>
                    expandInclude(pattern, sshDir, this._home));
                pending = pending.concat(
                    included.map(file => ({path: file, depth: depth + 1})));
            }
        }
        return hosts.sort((a, b) => a.localeCompare(b));
    }

    /**
     * @param {string} query - normalized; empty lists every host
     * @returns {object[]} launcher results, best first
     */
    search(query) {
        const results = [];
        for (const host of this._hosts) {
            let score;
            if (query) {
                const text = scoreFields(query, host.fields);
                if (text < MIN_SCORE)
                    continue;
                score = text + this._history.boost(query, host.key);
            } else {
                score = this._history.lastUsed(host.key);
            }
            results.push(this._result(host, score));
        }

        results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
        results.length = Math.min(results.length, MAX_RESULTS);
        return results;
    }

    _result(host, score) {
        return {
            key: host.key,
            kind: 'ssh',
            title: host.name,
            subtitle: `ssh ${host.name}`,
            badge: '',
            score,
            createIcon: size => new St.Icon({
                icon_name: 'network-server-symbolic',
                icon_size: size,
                style_class: 'dash-seek-symbolic-icon',
            }),
            hint: _('Connect'),
            altHint: '',
            activate: () => runInTerminal(this._settings, ['ssh', host.name]),
        };
    }

    destroy() {
        this._cancellable?.cancel();
        this._cancellable = null;
        this._hosts = [];
        this._onChanged = null;
        this._history = null;
        this._settings = null;
    }
}
