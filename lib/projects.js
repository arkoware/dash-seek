// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {normalize, scoreFields} from './fuzzy.js';
import {displayPath, expandHome, fillTemplate} from './parsers.js';
import {openTerminalIn} from './terminal.js';

// Project folders, reached with the "p " prefix.
//
// A project is a folder that contains ".git". The folders are found by a
// background scan when the launcher opens (at most once a minute); typing
// only searches the list that scan left behind.

const RESCAN_AFTER_MS = 60_000;
const MAX_FOLDERS = 5000;
const MAX_RESULTS = 30;
const MIN_SCORE = 100;
const BATCH = 200;
const ATTRIBUTES = 'standard::name,standard::type';

// Folders that are never worth walking into.
const SKIPPED = new Set([
    'node_modules', 'target', 'build', 'dist', 'out', 'vendor', 'venv',
    '__pycache__', 'bin', 'obj',
]);

// Tried in this order when no editor is chosen in the preferences.
const KNOWN_EDITORS = [
    'code.desktop',
    'com.microsoft.VSCode.desktop',
    'com.visualstudio.code.desktop',
    'codium.desktop',
    'com.vscodium.codium.desktop',
    'dev.zed.Zed.desktop',
    'org.gnome.Builder.desktop',
];

function listFolder(file, cancellable) {
    return new Promise((resolve, reject) => {
        file.enumerate_children_async(
            ATTRIBUTES, Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
            GLib.PRIORITY_LOW, cancellable, (source, result) => {
                let enumerator;
                try {
                    enumerator = source.enumerate_children_finish(result);
                } catch (error) {
                    reject(error);
                    return;
                }

                const infos = [];
                const next = () => {
                    enumerator.next_files_async(
                        BATCH, GLib.PRIORITY_LOW, cancellable, (source_, result_) => {
                            try {
                                const batch = source_.next_files_finish(result_);
                                if (batch.length > 0) {
                                    infos.push(...batch);
                                    next();
                                    return;
                                }
                                enumerator.close_async(GLib.PRIORITY_LOW, null, null);
                                resolve(infos);
                            } catch (error) {
                                reject(error);
                            }
                        });
                };
                next();
            });
    });
}

export class ProjectIndex {
    /**
     * @param {Gio.Settings} settings
     * @param {object} history - the pick history
     * @param {Function} onChanged - called when a scan found a different list
     */
    constructor(settings, history, onChanged) {
        this._settings = settings;
        this._history = history;
        this._onChanged = onChanged;
        this._home = GLib.get_home_dir();
        this._projects = [];
        this._scannedAt = 0;
        this._scannedFor = '';
        this._scanningFor = '';
        this._cancellable = null;
    }

    _config() {
        const roots = this._settings.get_strv('project-directories')
            .map(path => expandHome(path, this._home))
            .filter(Boolean);
        return {
            roots: [...new Set(roots)],
            depth: this._settings.get_int('project-depth'),
        };
    }

    /** Starts a scan unless a recent one for the same folders exists. */
    refresh() {
        if (!this._settings.get_boolean('provider-projects')) {
            this._cancellable?.cancel();
            this._projects = [];
            this._scannedFor = '';
            return;
        }

        const config = this._config();
        const signature = JSON.stringify(config);
        const now = GLib.get_monotonic_time() / 1000;
        if (signature === this._scannedFor && now - this._scannedAt < RESCAN_AFTER_MS)
            return;
        if (this._cancellable && signature === this._scanningFor)
            return;

        this._cancellable?.cancel();
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        this._scanningFor = signature;

        this._scan(config, cancellable)
            .then(projects => {
                if (cancellable.is_cancelled())
                    return;
                const before = this._projects.map(project => project.path).join('\n');
                const after = projects.map(project => project.path).join('\n');
                this._projects = projects;
                this._scannedAt = GLib.get_monotonic_time() / 1000;
                this._scannedFor = signature;
                if (before !== after)
                    this._onChanged?.();
            })
            .catch(error => {
                if (!cancellable.is_cancelled())
                    console.warn(`Dash Seek: project scan failed: ${error.message}`);
            })
            .finally(() => {
                if (this._cancellable === cancellable) {
                    this._cancellable = null;
                    this._scanningFor = '';
                }
            });
    }

    async _scan({roots, depth}, cancellable) {
        const found = new Map();
        let queue = roots.map(path => ({path, level: 0}));
        let visited = 0;

        while (queue.length > 0 && visited < MAX_FOLDERS) {
            const batch = queue.splice(0, 16);
            visited += batch.length;

            // eslint-disable-next-line no-await-in-loop
            const listings = await Promise.all(batch.map(folder =>
                listFolder(Gio.File.new_for_path(folder.path), cancellable)
                    .catch(() => null)));
            if (cancellable.is_cancelled())
                return [];

            const deeper = [];
            listings.forEach((infos, index) => {
                if (!infos)
                    return;
                const {path, level} = batch[index];
                if (infos.some(info => info.get_name() === '.git')) {
                    found.set(path, this._entry(path));
                    return;
                }
                if (level >= depth)
                    return;
                for (const info of infos) {
                    const name = info.get_name();
                    if (info.get_file_type() !== Gio.FileType.DIRECTORY ||
                        name.startsWith('.') || SKIPPED.has(name))
                        continue;
                    deeper.push({path: `${path}/${name}`, level: level + 1});
                }
            });
            queue = queue.concat(deeper);
        }

        return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
    }

    _entry(path) {
        const name = GLib.path_get_basename(path);
        const shown = displayPath(path, this._home);
        return {
            path,
            name,
            shown,
            key: `project:${path}`,
            fields: [
                {text: normalize(name), weight: 0.9, fuzzy: true},
                {text: normalize(shown), weight: 0.5, fuzzy: false, wordsOnly: true},
            ],
        };
    }

    /**
     * @param {string} query - normalized; empty lists everything when `listAll`
     * @param {boolean} listAll - true behind the "p " prefix
     * @returns {object[]} launcher results, unsorted unless `listAll`
     */
    search(query, listAll) {
        const results = [];
        for (const project of this._projects) {
            let score;
            if (query) {
                const text = scoreFields(query, project.fields);
                if (text < MIN_SCORE)
                    continue;
                score = text + this._history.boost(query, project.key);
            } else if (listAll) {
                score = this._history.lastUsed(project.key);
            } else {
                continue;
            }
            results.push(this._result(project, score, listAll));
        }

        if (listAll) {
            results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
            results.length = Math.min(results.length, MAX_RESULTS);
        }
        return results;
    }

    _result(project, score, listAll) {
        return {
            key: project.key,
            kind: 'project',
            title: project.name,
            subtitle: project.shown,
            badge: listAll ? '' : _('Project'),
            score,
            createIcon: size => new St.Icon({
                icon_name: 'folder-symbolic',
                icon_size: size,
                style_class: 'dash-seek-symbolic-icon',
            }),
            hint: _('Open in editor'),
            altHint: _('Open terminal'),
            activate: alternate => {
                if (alternate)
                    openTerminalIn(this._settings, project.path);
                else
                    this._openInEditor(project.path);
            },
        };
    }

    _openInEditor(path) {
        const choice = this._settings.get_string('project-editor');
        const context = global.create_app_launch_context(0, -1);

        if (choice === 'custom') {
            const [, template] = GLib.shell_parse_argv(
                this._settings.get_string('project-editor-command'));
            Gio.Subprocess.new(fillTemplate(template, path), Gio.SubprocessFlags.NONE);
            return;
        }

        const appSystem = Shell.AppSystem.get_default();
        const ids = choice ? [choice, ...KNOWN_EDITORS] : KNOWN_EDITORS;
        for (const id of ids) {
            const info = appSystem.lookup_app(id)?.get_app_info();
            if (info) {
                info.launch([Gio.File.new_for_path(path)], context);
                return;
            }
        }

        // No editor found: show the folder instead of doing nothing.
        Gio.AppInfo.launch_default_for_uri(GLib.filename_to_uri(path, null), context);
        Main.notify(_('Dash Seek'),
            _('No code editor found. Choose one in the Dash Seek preferences.'));
    }

    destroy() {
        this._cancellable?.cancel();
        this._cancellable = null;
        this._projects = [];
        this._onChanged = null;
        this._history = null;
        this._settings = null;
    }
}
