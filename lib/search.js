// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {normalize, scoreFields} from './fuzzy.js';
import {evaluate} from './calculator.js';
import {ProcessList} from './processes.js';
import {ProjectIndex} from './projects.js';
import {SshHosts} from './ssh.js';

// Everything the launcher can find. Local sources (apps, windows, calculator,
// system actions, URLs, commands) answer synchronously on every keystroke.
// GNOME's D-Bus search providers (Files, Settings, Characters, …) are asked
// asynchronously and reported one section at a time.
//
// A result is a plain object:
//   key        unique id, also used for the pick history
//   kind       'app' | 'window' | 'action' | 'calc' | 'url' | 'command' | 'web' |
//              'remote' | 'clip' | 'project' | 'process' | 'ssh'
//   title, subtitle, badge
//   createIcon(size) -> Clutter.Actor
//   activate(alternate)
//   hint, altHint   footer labels for Enter and Ctrl+Enter
//   noHistory       true when picking it should not be remembered
//   keepOpen        true when Enter acts on the row without closing the launcher

const MIN_SCORE = 100;
const REMOTE_MIN_QUERY = 2;
// How long the previous query's provider results may stay on screen while a
// slow provider is still answering. Late answers are shown when they arrive.
const REMOTE_SETTLE_MS = 400;
const SEARCH_PROVIDERS_SCHEMA = 'org.gnome.desktop.search-providers';
const CALCULATOR_PROVIDER_ID = 'org.gnome.Calculator.desktop';
const FILES_PROVIDER_ID = 'org.gnome.Nautilus.desktop';
const FILTERED_MAX_RESULTS = 30;

// Prefix filters: a letter and a space (or "=") narrow the search to one source.
const FILTERS = {
    a: {
        id: 'apps',
        label: () => _('Apps'),
        placeholder: () => _('Type to search applications'),
    },
    w: {
        id: 'windows',
        label: () => _('Windows'),
        placeholder: () => _('No open windows'),
    },
    f: {
        id: 'files',
        label: () => _('Files'),
        placeholder: () => _('Type to search files'),
    },
    c: {
        id: 'clipboard',
        label: () => _('Clipboard'),
        placeholder: () => _('Nothing copied yet'),
    },
    p: {
        id: 'projects',
        label: () => _('Projects'),
        placeholder: () => _('No projects found. Set the project folders in the preferences.'),
    },
    k: {
        id: 'processes',
        label: () => _('End process'),
        placeholder: () => _('No processes'),
    },
    s: {
        id: 'ssh',
        label: () => _('SSH'),
        placeholder: () => _('No hosts in ~/.ssh/config'),
    },
    '=': {
        id: 'calc',
        label: () => _('Calculator'),
        placeholder: () => _('Type an expression, for example 12 * (3 + 4)'),
    },
};
const URL_PATTERN = /^(https?:\/\/\S+|[\w-]+(\.[\w-]+)*\.[a-z]{2,}(:\d+)?(\/\S*)?)$/i;

function symbolicIcon(iconName, size) {
    return new St.Icon({
        icon_name: iconName,
        icon_size: size,
        style_class: 'dash-seek-symbolic-icon',
    });
}

function launchContext() {
    return global.create_app_launch_context(0, -1);
}

export class SearchEngine {
    constructor(settings, history, clipboard) {
        this._settings = settings;
        this._history = history;
        this._clipboard = clipboard;
        this._destroyed = false;

        this._appSystem = Shell.AppSystem.get_default();
        this._appIndex = null;
        this._usageRank = new Map();
        this._appSystem.connectObject('installed-changed', () => {
            this._appIndex = null;
            this._remoteProviders = null;
        }, this);

        this._systemActions = null;
        this._remoteSearch = null;
        this._remoteProviders = null;
        this._cancellable = null;
        this._generation = 0;
        this._remoteTimeoutId = 0;

        this._searchSettings = new Gio.Settings({schema_id: SEARCH_PROVIDERS_SCHEMA});
        this._searchSettings.connectObject('changed', () => {
            this._remoteProviders = null;
        }, this);

        // Set by the launcher: called when a source that loads in the
        // background has something new to show.
        this.onChanged = null;
        const changed = () => this.onChanged?.();
        this._projects = new ProjectIndex(settings, history, changed);
        this._processes = new ProcessList(settings);
        this._ssh = new SshHosts(settings, history, changed);

        this._options = {};
        this._readOptions();
        this._loadShellModules();
    }

    // These two modules are shell internals rather than extension API, so they
    // are loaded defensively: if a future release moves them, the launcher
    // simply loses that source instead of failing to load.
    async _loadShellModules() {
        try {
            const module = await import('resource:///org/gnome/shell/misc/systemActions.js');
            if (!this._destroyed)
                this._systemActions = module.getDefault();
        } catch (error) {
            console.warn(`Dash Seek: system actions unavailable: ${error.message}`);
        }

        try {
            const module = await import('resource:///org/gnome/shell/ui/remoteSearch.js');
            if (!this._destroyed)
                this._remoteSearch = module;
        } catch (error) {
            console.warn(`Dash Seek: search providers unavailable: ${error.message}`);
        }
    }

    _readOptions() {
        const s = this._settings;
        this._options = {
            windows: s.get_boolean('provider-windows'),
            calculator: s.get_boolean('provider-calculator'),
            actions: s.get_boolean('provider-system-actions'),
            remote: s.get_boolean('provider-remote'),
            remoteMax: s.get_int('remote-max-results'),
            web: s.get_boolean('provider-web'),
            webUrl: s.get_string('web-search-url'),
            commands: s.get_boolean('provider-commands'),
            maxLocal: s.get_int('max-local-results'),
            prefixes: s.get_boolean('prefix-filters'),
            clipboard: s.get_boolean('provider-clipboard'),
            projects: s.get_boolean('provider-projects'),
            projectsInSearch: s.get_boolean('projects-in-search'),
            processes: s.get_boolean('provider-processes'),
            ssh: s.get_boolean('provider-ssh'),
            disabledProviders: new Set(s.get_strv('disabled-remote-providers')),
        };
    }

    /** Called each time the launcher opens. */
    prepare() {
        this._readOptions();

        this._usageRank.clear();
        try {
            const mostUsed = Shell.AppUsage.get_default().get_most_used();
            mostUsed.forEach((app, index) => this._usageRank.set(app.get_id(), index));
        } catch (error) {
            console.warn(`Dash Seek: app usage unavailable: ${error.message}`);
        }

        this._ensureAppIndex();
        this._ensureRemoteProviders();

        this._projects.refresh();
        this._ssh.refresh();
        this._processes.reset();
    }

    // ---------------------------------------------------------------- apps

    _ensureAppIndex() {
        if (this._appIndex)
            return;

        const index = [];
        for (const info of this._appSystem.get_installed()) {
            try {
                if (!info.should_show())
                    continue;
                const id = info.get_id();
                const app = this._appSystem.lookup_app(id);
                if (!app)
                    continue;

                const name = app.get_name() ?? '';
                const executable = GLib.path_get_basename(info.get_executable() ?? '');
                const description = info.get_description() ?? '';
                const generic = info.get_generic_name?.() ?? '';
                const keywords = info.get_keywords?.() ?? [];

                index.push({
                    id,
                    app,
                    name,
                    description: description || generic,
                    fields: [
                        {text: normalize(name), weight: 1, fuzzy: true},
                        {text: normalize(executable), weight: 0.85, fuzzy: false},
                        {text: normalize(generic), weight: 0.7, fuzzy: false, wordsOnly: true},
                        {text: normalize(keywords.join(' ')), weight: 0.65, fuzzy: false, wordsOnly: true},
                        {text: normalize(description), weight: 0.4, fuzzy: false, wordsOnly: true},
                    ].filter(field => field.text),
                });
            } catch (error) {
                console.warn(`Dash Seek: skipping an application: ${error.message}`);
            }
        }
        this._appIndex = index;
    }

    _appResult(entry, score) {
        const {app} = entry;
        const running = app.state === Shell.AppState.RUNNING;
        return {
            key: `app:${entry.id}`,
            kind: 'app',
            title: entry.name,
            subtitle: entry.description,
            badge: running ? _('Running') : '',
            score,
            createIcon: size => app.create_icon_texture(size),
            hint: running ? _('Switch to') : _('Open'),
            altHint: _('New window'),
            activate: alternate => {
                if (alternate && app.can_open_new_window())
                    app.open_new_window(-1);
                else
                    app.activate();
            },
        };
    }

    _usageBoost(id) {
        const rank = this._usageRank.get(id);
        return rank === undefined ? 0 : Math.max(0, 50 - rank * 2.5);
    }

    _searchApps(query, out) {
        this._ensureAppIndex();
        for (const entry of this._appIndex) {
            const text = scoreFields(query, entry.fields);
            if (text < MIN_SCORE)
                continue;
            const key = `app:${entry.id}`;
            const score = text +
                this._usageBoost(entry.id) +
                this._history.boost(query, key) +
                (entry.app.state === Shell.AppState.RUNNING ? 10 : 0);
            out.push(this._appResult(entry, score));
        }
    }

    // ------------------------------------------------------------- windows

    // With `listAll` (the "w " filter) an empty query lists every window,
    // most recently used first.
    _searchWindows(query, out, listAll = false) {
        if (query.length < (listAll ? 0 : 2))
            return;

        const tracker = Shell.WindowTracker.get_default();
        const windows = global.display.get_tab_list(Meta.TabList.NORMAL, null);

        for (const window of windows) {
            if (window.skip_taskbar)
                continue;

            const title = window.get_title() ?? '';
            const app = tracker.get_window_app(window);
            const appName = app?.get_name() ?? '';
            const text = scoreFields(query, [
                {text: normalize(title), weight: 0.92, fuzzy: false},
                {text: normalize(appName), weight: 0.8, fuzzy: false},
            ]);
            if (query && text < MIN_SCORE)
                continue;

            const workspace = window.get_workspace();
            let where = appName;
            if (workspace && !window.is_on_all_workspaces()) {
                const label = _('Workspace %d').replace('%d', workspace.index() + 1);
                where = where ? `${where} · ${label}` : label;
            }

            const key = `window:${window.get_id()}`;
            out.push({
                key,
                kind: 'window',
                title: title || appName,
                subtitle: where,
                badge: _('Window'),
                score: query ? text : 1000 - out.length,
                createIcon: size => app?.create_icon_texture(size) ??
                    symbolicIcon('focus-windows-symbolic', size),
                hint: _('Switch to'),
                altHint: '',
                noHistory: true,
                activate: () => Main.activateWindow(window),
            });
        }
    }

    // ------------------------------------------------------ system actions

    _searchActions(query, out) {
        if (!this._systemActions || query.length < 3)
            return;

        let ids;
        try {
            ids = this._systemActions.getMatchingActions(query.split(/\s+/));
        } catch (error) {
            console.warn(`Dash Seek: system actions failed: ${error.message}`);
            return;
        }

        const actions = this._systemActions;
        for (const id of ids) {
            const key = `action:${id}`;
            const iconName = actions.getIconName(id);
            out.push({
                key,
                kind: 'action',
                title: actions.getName(id),
                subtitle: '',
                badge: _('System'),
                score: 650 + this._history.boost(query, key),
                createIcon: size => symbolicIcon(iconName, size),
                hint: _('Run'),
                altHint: '',
                activate: () => actions.activateAction(id),
            });
        }
    }

    // ---------------------------------------------- calculator, URL, shell

    _calculatorResult(rawQuery) {
        const result = evaluate(rawQuery);
        if (!result)
            return null;

        return {
            key: 'calc:result',
            kind: 'calc',
            title: `= ${result.text}`,
            subtitle: rawQuery,
            badge: _('Calculator'),
            score: 5000,
            createIcon: size => symbolicIcon('accessories-calculator-symbolic', size),
            hint: _('Copy result'),
            altHint: '',
            noHistory: true,
            activate: () => St.Clipboard.get_default().set_text(
                St.ClipboardType.CLIPBOARD, result.text),
        };
    }

    _urlResult(rawQuery) {
        if (!URL_PATTERN.test(rawQuery))
            return null;

        const uri = /^https?:\/\//i.test(rawQuery) ? rawQuery : `https://${rawQuery}`;
        return {
            key: 'url:open',
            kind: 'url',
            title: rawQuery,
            subtitle: _('Open in the default browser'),
            badge: _('Link'),
            score: 640,
            createIcon: size => symbolicIcon('web-browser-symbolic', size),
            hint: _('Open link'),
            altHint: '',
            noHistory: true,
            activate: () => Gio.AppInfo.launch_default_for_uri(uri, launchContext()),
        };
    }

    _commandResult(rawQuery) {
        const command = rawQuery.slice(1).trim();
        return {
            key: 'command:run',
            kind: 'command',
            title: command || _('Type a command to run'),
            subtitle: command ? _('Run as a command') : '',
            badge: _('Command'),
            score: 5000,
            createIcon: size => symbolicIcon('utilities-terminal-symbolic', size),
            hint: _('Run'),
            altHint: '',
            noHistory: true,
            activate: () => {
                if (!command)
                    return;
                try {
                    const [, argv] = GLib.shell_parse_argv(command);
                    Gio.Subprocess.new(argv, Gio.SubprocessFlags.NONE);
                } catch (error) {
                    Main.notifyError(_('Could not run the command'), error.message);
                }
            },
        };
    }

    /**
     * The "search the web" row shown under everything else.
     *
     * @param {string} text - the text of the entry
     * @returns {object | null}
     */
    webResult(text) {
        const {web, webUrl} = this._options;
        const {filter, term: rawQuery, command} = this.parse(text);
        if (!web || !rawQuery || filter || command || !webUrl.includes('%s'))
            return null;

        const uri = webUrl.replace('%s', encodeURIComponent(rawQuery));
        let host = '';
        try {
            host = GLib.Uri.parse(uri, GLib.UriFlags.NONE).get_host() ?? '';
        } catch {
            return null;
        }

        return {
            key: 'web:search',
            kind: 'web',
            title: _('Search the web for “%s”').replace('%s', rawQuery),
            subtitle: host.replace(/^www\./, ''),
            badge: '',
            score: 0,
            createIcon: size => symbolicIcon('system-search-symbolic', size),
            hint: _('Search the web'),
            altHint: '',
            noHistory: true,
            activate: () => Gio.AppInfo.launch_default_for_uri(uri, launchContext()),
        };
    }

    // ---------------------------------------------------------------- local

    /**
     * Splits the text of the entry into an optional prefix filter and the
     * term to search for.
     *
     * @param {string} text
     * @returns {{filter: object | null, term: string, command: boolean}}
     */
    parse(text) {
        const options = this._options;
        const input = text.trimStart();

        if (options.commands && input.startsWith('>'))
            return {filter: null, term: input.trim(), command: true};

        if (input.startsWith('=') && options.prefixes && options.calculator)
            return {filter: FILTERS['='], term: input.slice(1).trim(), command: false};

        const match = /^([awfcpks])\s+(.*)$/s.exec(input);
        if (match) {
            const [, letter, rest] = match;
            // The sources that exist only behind a prefix have their own
            // switch; the others follow the "prefix filters" one.
            const own = {
                c: options.clipboard,
                p: options.projects,
                k: options.processes,
                s: options.ssh,
            };
            const allowed = letter in own
                ? own[letter]
                : options.prefixes &&
                    (letter !== 'w' || options.windows) &&
                    (letter !== 'f' || options.remote);
            if (allowed)
                return {filter: FILTERS[letter], term: rest.trim(), command: false};
        }

        return {filter: null, term: input.trim(), command: false};
    }

    /**
     * @param {string} text
     * @returns {string} the key the pick history files this query under
     */
    historyKey(text) {
        return normalize(this.parse(text).term).replace(/\s+/g, ' ');
    }

    _searchFiltered(filter, term) {
        const query = normalize(term).replace(/\s+/g, ' ');
        const results = [];

        switch (filter.id) {
        case 'apps':
            if (query)
                this._guard(() => this._searchApps(query, results));
            break;
        case 'windows':
            this._guard(() => this._searchWindows(query, results, true));
            break;
        case 'clipboard':
            return this._guard(() => this._clipboard?.search(term)) ?? [];
        case 'projects':
            return this._guard(() => this._projects.search(query, true)) ?? [];
        case 'processes':
            return this._guard(() => this._processes.search(term)) ?? [];
        case 'ssh':
            return this._guard(() => this._ssh.search(query)) ?? [];
        case 'calc': {
            const calc = this._guard(() => this._calculatorResult(term));
            return calc ? [calc] : [];
        }
        default:
            // 'files' is answered by a search provider, not locally.
            return [];
        }

        results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
        results.length = Math.min(results.length, FILTERED_MAX_RESULTS);
        return results;
    }

    /**
     * @param {string} text - the text of the entry
     * @returns {object[]} best first
     */
    searchLocal(text) {
        const options = this._options;
        const {filter, term: rawQuery, command} = this.parse(text);

        if (command)
            return [this._commandResult(rawQuery)];
        if (filter)
            return this._searchFiltered(filter, rawQuery);

        const query = normalize(rawQuery).replace(/\s+/g, ' ');
        if (!query)
            return [];

        const results = [];
        this._guard(() => this._searchApps(query, results));
        if (options.windows)
            this._guard(() => this._searchWindows(query, results));
        if (options.actions)
            this._guard(() => this._searchActions(query, results));
        if (options.projects && options.projectsInSearch && query.length >= 2)
            results.push(...this._guard(() => this._projects.search(query, false)) ?? []);

        const url = this._guard(() => this._urlResult(rawQuery));
        if (url)
            results.push(url);

        results.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
        results.length = Math.min(results.length, options.maxLocal);

        if (options.calculator) {
            const calc = this._guard(() => this._calculatorResult(rawQuery));
            if (calc)
                results.unshift(calc);
        }
        return results;
    }

    // One misbehaving source must never take the whole launcher down.
    _guard(callback) {
        try {
            return callback();
        } catch (error) {
            console.warn(`Dash Seek: a search source failed: ${error.message}`);
            return null;
        }
    }

    /**
     * What to show before anything is typed: the apps used most.
     *
     * @param {number} limit
     * @returns {object[]}
     */
    suggestions(limit) {
        this._ensureAppIndex();
        const byId = new Map(this._appIndex.map(entry => [entry.id, entry]));
        const picked = [];
        const seen = new Set();

        const add = id => {
            const entry = byId.get(id);
            if (entry && !seen.has(id) && picked.length < limit) {
                seen.add(id);
                picked.push(this._appResult(entry, 0));
            }
        };

        // Most recently picked from this launcher first, then the shell's own
        // usage statistics, then the dash favourites as a last resort.
        this._appIndex
            .map(entry => ({id: entry.id, t: this._history.lastUsed(`app:${entry.id}`)}))
            .filter(item => item.t > 0)
            .sort((a, b) => b.t - a.t)
            .slice(0, Math.ceil(limit / 2))
            .forEach(item => add(item.id));

        [...this._usageRank.entries()]
            .sort((a, b) => a[1] - b[1])
            .forEach(([id]) => add(id));

        if (picked.length < limit) {
            try {
                global.settings.get_strv('favorite-apps').forEach(add);
            } catch {
                // no favourites available
            }
        }
        return picked;
    }

    // --------------------------------------------------------------- remote

    _ensureRemoteProviders() {
        if (this._remoteProviders || !this._remoteSearch)
            return;
        try {
            this._remoteProviders =
                this._remoteSearch.loadRemoteSearchProviders(this._searchSettings);
        } catch (error) {
            console.warn(`Dash Seek: could not load search providers: ${error.message}`);
            this._remoteProviders = [];
        }
    }

    /** @returns {boolean} whether a query of this text will reach remote providers */
    wantsRemote(text) {
        const {filter, term, command} = this.parse(text);
        if (!this._options.remote || command || term.length < REMOTE_MIN_QUERY)
            return false;
        return !filter || filter.id === 'files';
    }

    /**
     * Asks the D-Bus providers. `onSection(index, section)` is called once per
     * provider as it answers (section is null when it found nothing), and
     * `onDone()` once when all answered or the settle time passed (late
     * answers may still arrive after that).
     *
     * @param {string} text - the text of the entry
     * @param {Function} onSection
     * @param {Function} onDone
     */
    searchRemote(text, onSection, onDone) {
        this.cancelRemote();

        this._ensureRemoteProviders();
        const options = this._options;
        const {filter, term: rawQuery} = this.parse(text);
        const providers = (this._remoteProviders ?? []).filter(provider => {
            if (options.disabledProviders.has(provider.id))
                return false;
            if (filter)
                return provider.id === FILES_PROVIDER_ID;
            return !(options.calculator && provider.id === CALCULATOR_PROVIDER_ID);
        });

        if (!this.wantsRemote(text) || providers.length === 0) {
            onDone();
            return;
        }

        const generation = this._generation;
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        const terms = rawQuery.split(/\s+/).filter(Boolean);
        const current = () =>
            !this._destroyed && generation === this._generation && !cancellable.is_cancelled();

        let pending = providers.length;
        let finished = false;
        const finish = () => {
            if (finished || !current())
                return;
            finished = true;
            if (this._remoteTimeoutId) {
                GLib.source_remove(this._remoteTimeoutId);
                this._remoteTimeoutId = 0;
            }
            onDone();
        };

        this._remoteTimeoutId = GLib.timeout_add(
            GLib.PRIORITY_DEFAULT, REMOTE_SETTLE_MS, () => {
                this._remoteTimeoutId = 0;
                finish();
                return GLib.SOURCE_REMOVE;
            });

        providers.forEach((provider, index) => {
            this._queryProvider(provider, terms, cancellable,
                filter ? FILTERED_MAX_RESULTS : options.remoteMax)
                .then(results => {
                    if (!current())
                        return;
                    onSection(index, results.length === 0 ? null : {
                        title: provider.appInfo.get_name(),
                        results,
                    });
                })
                .catch(error => {
                    if (current())
                        console.warn(`Dash Seek: provider ${provider.id} failed: ${error.message}`);
                })
                .finally(() => {
                    if (--pending === 0)
                        finish();
                });
        });
    }

    async _queryProvider(provider, terms, cancellable, max) {
        let ids = await provider.getInitialResultSet(terms, cancellable);
        if (cancellable.is_cancelled() || !ids?.length)
            return [];

        ids = provider.filterResults(ids, max).slice(0, max);
        const metas = await provider.getResultMetas(ids, cancellable);
        if (cancellable.is_cancelled() || !metas?.length)
            return [];

        const appIcon = provider.appInfo.get_icon();
        return metas.filter(meta => meta?.id && meta.name).map(meta => ({
            key: `remote:${provider.id}:${meta.id}`,
            kind: 'remote',
            title: String(meta.name),
            subtitle: meta.description ? String(meta.description).replace(/\s+/g, ' ') : '',
            badge: '',
            score: 0,
            noHistory: true,
            createIcon: size => {
                let icon = null;
                try {
                    icon = meta.createIcon(size);
                } catch {
                    // fall through to the provider's own icon
                }
                return icon ?? new St.Icon({gicon: appIcon, icon_size: size});
            },
            hint: _('Open'),
            altHint: '',
            activate: () => provider.activateResult(meta.id, terms),
        }));
    }

    cancelRemote() {
        this._generation++;
        this._cancellable?.cancel();
        this._cancellable = null;
        if (this._remoteTimeoutId) {
            GLib.source_remove(this._remoteTimeoutId);
            this._remoteTimeoutId = 0;
        }
    }

    destroy() {
        this._destroyed = true;
        this.onChanged = null;
        this.cancelRemote();
        this._projects.destroy();
        this._processes.destroy();
        this._ssh.destroy();
        this._appSystem.disconnectObject(this);
        this._searchSettings.disconnectObject(this);
        this._searchSettings = null;
        this._appIndex = null;
        this._remoteProviders = null;
        this._remoteSearch = null;
        this._systemActions = null;
        this._clipboard = null;
        this._usageRank.clear();
    }
}
