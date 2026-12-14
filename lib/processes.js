// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {normalize, scoreFields} from './fuzzy.js';
import {formatMemory, parseCmdline, parseProcStatus, processName} from './parsers.js';

// Ending processes, reached with the "k " prefix only.
//
// Lists the processes of the logged-in user, never those of the system, and
// leaves out the ones the session itself stands on. /proc is read only while
// the prefix is in use, and the list is reused for five seconds.

const CACHE_MS = 5000;
const MAX_RESULTS = 30;
const MIN_SCORE = 100;
const COMMAND_CHARS = 140;

// Ending one of these ends the whole session.
const PROTECTED = new Set([
    'gnome-shell', 'systemd', '(sd-pam)', 'gnome-session-b', 'gnome-session-i',
    'gnome-session-s', 'gnome-session-c', 'dbus-broker', 'dbus-broker-lau',
    'dbus-daemon', 'Xwayland', 'gdm-wayland-ses', 'gdm-session-wor',
]);

const decoder = new TextDecoder();

function readProc(pid, file) {
    try {
        const [, bytes] = GLib.file_get_contents(`/proc/${pid}/${file}`);
        return decoder.decode(bytes);
    } catch {
        // the process ended, or it is not ours to read
        return null;
    }
}

export class ProcessList {
    constructor(settings) {
        this._settings = settings;
        const credentials = new Gio.Credentials();
        this._uid = credentials.get_unix_user();
        this._ownPid = credentials.get_unix_pid();
        this._cache = null;
        this._cachedAt = 0;
        // The process waiting for a second Enter, and the query it was
        // picked under.
        this._armed = null;
    }

    /** Called when the launcher opens. */
    reset() {
        this._cache = null;
        this._armed = null;
    }

    _snapshot() {
        const now = GLib.get_monotonic_time() / 1000;
        if (this._cache && now - this._cachedAt < CACHE_MS)
            return this._cache;

        const processes = [];
        let dir = null;
        try {
            dir = GLib.Dir.open('/proc', 0);
            let entry;
            while ((entry = dir.read_name()) !== null) {
                if (!/^\d+$/.test(entry))
                    continue;
                const pid = Number(entry);
                if (pid === this._ownPid)
                    continue;

                const status = parseProcStatus(readProc(pid, 'status'));
                if (!status || status.uid !== this._uid || PROTECTED.has(status.name))
                    continue;

                const argv = parseCmdline(readProc(pid, 'cmdline'));
                const name = processName(status.name, argv);
                const command = argv.join(' ');
                processes.push({
                    pid,
                    comm: status.name,
                    name,
                    command,
                    rssKb: status.rssKb,
                    fields: [
                        {text: normalize(name), weight: 1, fuzzy: false},
                        {text: normalize(command), weight: 0.6, fuzzy: false, wordsOnly: true},
                    ],
                });
            }
        } finally {
            dir?.close();
        }

        processes.sort((a, b) => b.rssKb - a.rssKb);
        this._cache = processes;
        this._cachedAt = now;
        return processes;
    }

    /**
     * @param {string} term - what follows the "k " prefix; empty lists the
     *     processes using the most memory
     * @returns {object[]} launcher results, best first
     */
    search(term) {
        const query = normalize(term).replace(/\s+/g, ' ').trim();
        if (this._armed && this._armed.query !== query)
            this._armed = null;

        let matches = this._snapshot().map(process => ({process, score: 1}));
        if (query) {
            // A number finds a process by its id.
            for (const match of matches) {
                match.score = String(match.process.pid) === query
                    ? 2000 : scoreFields(query, match.process.fields);
            }
            matches = matches.filter(match => match.score >= MIN_SCORE);
            matches.sort((a, b) =>
                b.score - a.score || b.process.rssKb - a.process.rssKb);
        }

        return matches.slice(0, MAX_RESULTS)
            .map(({process}) => this._result(process, query));
    }

    _result(process, query) {
        const confirm = this._settings.get_boolean('process-confirm');
        const armed = this._armed?.pid === process.pid ? this._armed : null;
        const command = process.command.length > COMMAND_CHARS
            ? `${process.command.slice(0, COMMAND_CHARS)}…` : process.command;

        let title = process.name;
        if (armed) {
            title = (armed.force ? _('Force kill %s?') : _('End %s?'))
                .replace('%s', process.name);
        }

        return {
            key: `process:${process.pid}`,
            kind: 'process',
            title,
            subtitle: armed
                ? _('Press Enter again to confirm, or keep typing to cancel')
                : `PID ${process.pid}${command ? ` · ${command}` : ''}`,
            badge: formatMemory(process.rssKb),
            score: 0,
            noHistory: true,
            // The first Enter only arms the row; the launcher stays open.
            keepOpen: confirm && !armed,
            createIcon: size => new St.Icon({
                icon_name: armed ? 'dialog-warning-symbolic' : 'process-stop-symbolic',
                icon_size: size,
                style_class: 'dash-seek-symbolic-icon',
            }),
            hint: armed ? _('Confirm') : _('End process'),
            altHint: armed ? '' : _('Force kill'),
            activate: alternate => {
                if (confirm && !armed) {
                    this._armed = {pid: process.pid, force: alternate, query};
                    return;
                }
                this._armed = null;
                this._signal(process, armed ? armed.force || alternate : alternate);
            },
        };
    }

    _signal(process, force) {
        // The id may have been handed to another program since the list was
        // read; only signal what is still the same process of this user.
        const status = parseProcStatus(readProc(process.pid, 'status'));
        if (!status || status.uid !== this._uid || status.name !== process.comm)
            throw new Error(_('%s has already ended').replace('%s', process.name));

        Gio.Subprocess.new(
            ['kill', force ? '-KILL' : '-TERM', String(process.pid)],
            Gio.SubprocessFlags.NONE);
        this._cache = null;
    }

    destroy() {
        this._cache = null;
        this._armed = null;
        this._settings = null;
    }
}
