// SPDX-License-Identifier: GPL-3.0-or-later

import Adw from 'gi://Adw';
import Gdk from 'gi://Gdk';
import Gio from 'gi://Gio';
import GioUnix from 'gi://GioUnix';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

function switchRow(settings, key, title, subtitle = '') {
    const row = new Adw.SwitchRow({title, subtitle});
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function spinRow(settings, key, title, subtitle, {lower, upper, step, digits = 0}) {
    const row = new Adw.SpinRow({
        title,
        subtitle,
        digits,
        adjustment: new Gtk.Adjustment({
            lower,
            upper,
            step_increment: step,
            page_increment: step * 5,
        }),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function comboRow(settings, key, title, subtitle, labels) {
    const row = new Adw.ComboRow({
        title,
        subtitle,
        model: Gtk.StringList.new(labels),
    });
    settings.bind(key, row, 'selected', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function entryRow(settings, key, title) {
    const row = new Adw.EntryRow({title, show_apply_button: true});
    row.text = settings.get_string(key);
    row.connect('apply', () => settings.set_string(key, row.text.trim()));
    settings.connect(`changed::${key}`, () => {
        const value = settings.get_string(key);
        if (row.text !== value)
            row.text = value;
    });
    return row;
}

function colorRow(settings, key, title) {
    const rgba = new Gdk.RGBA();
    if (!rgba.parse(settings.get_string(key)))
        rgba.parse('rgb(34,34,38)');

    const button = new Gtk.ColorDialogButton({
        valign: Gtk.Align.CENTER,
        dialog: new Gtk.ColorDialog({with_alpha: false, title}),
        rgba,
    });
    button.connect('notify::rgba', () => {
        const c = button.rgba;
        const channel = v => Math.round(v * 255);
        settings.set_string(
            key, `rgb(${channel(c.red)},${channel(c.green)},${channel(c.blue)})`);
    });

    const row = new Adw.ActionRow({title, activatable_widget: button});
    row.add_suffix(button);
    return row;
}

// Applications that can open a project folder: code editors and IDEs.
function listEditors() {
    const editors = [];
    for (const info of Gio.AppInfo.get_all()) {
        const id = info.get_id() ?? '';
        if (!info.should_show() || !id)
            continue;
        const categories = (info.get_categories?.() ?? '').split(';');
        const jetbrains = id.startsWith('jetbrains-') && !id.includes('toolbox');
        if (categories.includes('IDE') || categories.includes('TextEditor') || jetbrains)
            editors.push({id, name: info.get_display_name()});
    }
    return editors.sort((a, b) => a.name.localeCompare(b.name));
}

// A row that picks the editor: automatic, one of the installed ones, or a
// command typed into the row below it.
function editorRow(settings) {
    const editors = listEditors();
    const saved = settings.get_string('project-editor');
    if (saved && saved !== 'custom' && !editors.some(editor => editor.id === saved))
        editors.push({id: saved, name: saved});

    const ids = ['', ...editors.map(editor => editor.id), 'custom'];
    const row = new Adw.ComboRow({
        title: _('Open projects with'),
        model: Gtk.StringList.new([
            _('Automatic'),
            ...editors.map(editor => editor.name),
            _('Custom command'),
        ]),
    });
    row.selected = Math.max(0, ids.indexOf(saved));
    row.connect('notify::selected', () => {
        const id = ids[row.selected] ?? '';
        if (settings.get_string('project-editor') !== id)
            settings.set_string('project-editor', id);
    });
    return row;
}

// One row per project folder, each with a remove button, and a row that
// opens a folder chooser to add another.
function addFolderRows(group, settings, window) {
    const key = 'project-directories';
    let rows = [];

    const rebuild = () => {
        for (const row of rows)
            group.remove(row);
        rows = [];

        for (const path of settings.get_strv(key)) {
            const row = new Adw.ActionRow({title: path, title_selectable: true});
            const remove = new Gtk.Button({
                icon_name: 'user-trash-symbolic',
                valign: Gtk.Align.CENTER,
                tooltip_text: _('Remove this folder'),
            });
            remove.add_css_class('flat');
            remove.connect('clicked', () => {
                settings.set_strv(key, settings.get_strv(key).filter(p => p !== path));
            });
            row.add_suffix(remove);
            group.add(row);
            rows.push(row);
        }

        const addRow = new Adw.ActionRow({
            title: _('Add a folder…'),
            subtitle: _('Folders that do not exist are skipped'),
            activatable: true,
        });
        addRow.add_suffix(new Gtk.Image({icon_name: 'list-add-symbolic'}));
        addRow.connect('activated', () => {
            const dialog = new Gtk.FileDialog({title: _('Project folder'), modal: true});
            dialog.select_folder(window, null, (source, result) => {
                let path = null;
                try {
                    path = source.select_folder_finish(result)?.get_path();
                } catch {
                    // dismissed
                }
                if (!path)
                    return;
                const home = GLib.get_home_dir();
                if (path.startsWith(`${home}/`))
                    path = `~${path.slice(home.length)}`;
                const current = settings.get_strv(key);
                if (!current.includes(path))
                    settings.set_strv(key, [...current, path]);
            });
        });
        group.add(addRow);
        rows.push(addRow);
    };

    settings.connect(`changed::${key}`, rebuild);
    rebuild();
}

// The search providers installed on this system, read the same way the shell
// does: *.ini files in gnome-shell/search-providers of every data directory.
function listSearchProviders() {
    const providers = new Map();
    const dirs = [GLib.get_user_data_dir(), ...GLib.get_system_data_dirs()];

    for (const dir of dirs) {
        const path = GLib.build_filenamev([dir, 'gnome-shell', 'search-providers']);
        let names = [];
        try {
            const enumerator = Gio.File.new_for_path(path).enumerate_children(
                'standard::name', Gio.FileQueryInfoFlags.NONE, null);
            let info;
            while ((info = enumerator.next_file(null)))
                names.push(info.get_name());
            enumerator.close(null);
        } catch {
            continue;
        }

        for (const name of names.filter(n => n.endsWith('.ini'))) {
            try {
                const keyfile = new GLib.KeyFile();
                keyfile.load_from_file(GLib.build_filenamev([path, name]), GLib.KeyFileFlags.NONE);
                const id = keyfile.get_string('Shell Search Provider', 'DesktopId');
                if (providers.has(id))
                    continue;
                const appInfo = GioUnix.DesktopAppInfo.new(id);
                if (appInfo?.should_show())
                    providers.set(id, appInfo);
            } catch {
                // not a usable provider file
            }
        }
    }

    return [...providers.entries()]
        .map(([id, appInfo]) => ({id, name: appInfo.get_name(), icon: appInfo.get_icon()}))
        .sort((a, b) => a.name.localeCompare(b.name));
}

function providerRow(settings, provider) {
    const key = 'disabled-remote-providers';
    const row = new Adw.SwitchRow({
        title: provider.name,
        active: !settings.get_strv(key).includes(provider.id),
    });
    if (provider.icon)
        row.add_prefix(new Gtk.Image({gicon: provider.icon, pixel_size: 24}));

    row.connect('notify::active', () => {
        const disabled = new Set(settings.get_strv(key));
        if (row.active)
            disabled.delete(provider.id);
        else
            disabled.add(provider.id);
        settings.set_strv(key, [...disabled].sort());
    });
    return row;
}

// A row that shows a shortcut and lets the user record a new one.
const ShortcutRow = GObject.registerClass(
class DashSeekShortcutRow extends Adw.ActionRow {
    constructor(settings, key, title, subtitle) {
        super({title, subtitle, activatable: true});
        this._settings = settings;
        this._key = key;

        this._label = new Gtk.Label({valign: Gtk.Align.CENTER});
        this._label.add_css_class('dim-label');
        this.add_suffix(this._label);

        const clear = new Gtk.Button({
            icon_name: 'edit-clear-symbolic',
            tooltip_text: _('Remove shortcut'),
            valign: Gtk.Align.CENTER,
        });
        clear.add_css_class('flat');
        clear.connect('clicked', () => this._settings.set_strv(this._key, []));
        this.add_suffix(clear);

        this.connect('activated', () => this._record());
        this._settings.connect(`changed::${key}`, () => this._sync());
        this._sync();
    }

    _sync() {
        const [accelerator] = this._settings.get_strv(this._key);
        let text = _('Disabled');
        if (accelerator) {
            const [ok, keyval, mods] = Gtk.accelerator_parse(accelerator);
            text = ok ? Gtk.accelerator_get_label(keyval, mods) : accelerator;
        }
        this._label.label = text;
    }

    _record() {
        const dialog = new Adw.Dialog({
            title: _('Set Shortcut'),
            content_width: 380,
        });

        const status = new Adw.StatusPage({
            icon_name: 'preferences-desktop-keyboard-shortcuts-symbolic',
            title: _('Press the new shortcut'),
            description: _('Esc cancels · Backspace disables the shortcut'),
        });
        const view = new Adw.ToolbarView({content: status});
        view.add_top_bar(new Adw.HeaderBar());
        dialog.set_child(view);

        const controller = new Gtk.EventControllerKey({
            propagation_phase: Gtk.PropagationPhase.CAPTURE,
        });
        controller.connect('key-pressed', (_c, keyval, keycode, state) => {
            const mods = state & Gtk.accelerator_get_default_mod_mask();

            if (mods === 0 && keyval === Gdk.KEY_Escape) {
                dialog.close();
                return Gdk.EVENT_STOP;
            }
            if (mods === 0 && keyval === Gdk.KEY_BackSpace) {
                this._settings.set_strv(this._key, []);
                dialog.close();
                return Gdk.EVENT_STOP;
            }

            // A shortcut needs a modifier (function keys are fine alone), and
            // a lone modifier press is not a shortcut yet.
            const isFunctionKey = keyval >= Gdk.KEY_F1 && keyval <= Gdk.KEY_F35;
            const onlyShift = (mods & ~Gdk.ModifierType.SHIFT_MASK) === 0;
            if (!Gtk.accelerator_valid(keyval, mods) || (onlyShift && !isFunctionKey))
                return Gdk.EVENT_STOP;

            const accelerator = Gtk.accelerator_name_with_keycode(
                null, Gdk.keyval_to_lower(keyval), keycode, mods);
            this._settings.set_strv(this._key, [accelerator]);
            dialog.close();
            return Gdk.EVENT_STOP;
        });
        dialog.add_controller(controller);
        dialog.present(this.get_root());
    }
});

export default class DashSeekPreferences extends ExtensionPreferences {
    fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_default_size(660, 760);
        window.search_enabled = true;

        window.add(this._generalPage(settings, window));
        window.add(this._appearancePage(settings));
        window.add(this._searchPage(settings, window));
        window.add(this._toolsPage(settings, window));
    }

    _generalPage(settings) {
        const page = new Adw.PreferencesPage({
            title: _('General'),
            icon_name: 'preferences-system-symbolic',
        });

        const shortcuts = new Adw.PreferencesGroup({
            title: _('Shortcuts'),
            description: _('Either shortcut opens the launcher; pressing it again closes it.'),
        });
        shortcuts.add(new ShortcutRow(settings, 'shortcut-toggle',
            _('Open launcher'), ''));
        shortcuts.add(new ShortcutRow(settings, 'shortcut-toggle-secondary',
            _('Open launcher (alternative)'), ''));
        page.add(shortcuts);

        const behaviour = new Adw.PreferencesGroup({title: _('Behaviour')});
        behaviour.add(comboRow(settings, 'monitor-mode', _('Show on'), '', [
            _('Monitor with the focused window'),
            _('Monitor with the pointer'),
            _('Primary monitor'),
        ]));
        behaviour.add(switchRow(settings, 'show-suggestions',
            _('Suggestions'),
            _('Show the apps you use most before you type anything')));
        behaviour.add(switchRow(settings, 'escape-clears-first',
            _('Escape clears first'),
            _('The first press empties the search field, the second closes')));
        behaviour.add(switchRow(settings, 'show-panel-indicator',
            _('Top bar button'),
            _('Add a search button to the top bar')));
        page.add(behaviour);

        const keys = new Adw.PreferencesGroup({title: _('Keys inside the launcher')});
        for (const [title, subtitle] of [
            [_('Enter'), _('Open the selected result')],
            [_('Ctrl + Enter'), _('Open a new window of the selected app')],
            [_('↑ ↓, Tab, Ctrl + N / P / J / K'), _('Move the selection')],
            [_('Alt + 1 … 9'), _('Open that row directly')],
            [_('> command'), _('Run a command')],
            [_('a , w , f  followed by a space'), _('Search only apps, windows or files')],
            [_('c  followed by a space'), _('Clipboard history; Ctrl + Enter pastes')],
            [_('p  followed by a space'), _('Projects; Ctrl + Enter opens a terminal there')],
            [_('k  followed by a space'), _('End a process; Ctrl + Enter force-kills')],
            [_('s  followed by a space'), _('SSH hosts')],
            [_('= expression'), _('Calculator only')],
        ])
            keys.add(new Adw.ActionRow({title, subtitle}));
        page.add(keys);

        return page;
    }

    _appearancePage(settings) {
        const page = new Adw.PreferencesPage({
            title: _('Appearance'),
            icon_name: 'applications-graphics-symbolic',
        });

        const panel = new Adw.PreferencesGroup({title: _('Panel')});
        panel.add(comboRow(settings, 'color-scheme', _('Colours'), '', [
            _('Follow the shell'),
            _('Dark'),
            _('Light'),
        ]));
        const custom = switchRow(settings, 'use-custom-background',
            _('Custom panel colour'), '');
        const color = colorRow(settings, 'background-color', _('Panel colour'));
        settings.bind('use-custom-background', color, 'sensitive',
            Gio.SettingsBindFlags.GET);
        panel.add(custom);
        panel.add(color);
        panel.add(spinRow(settings, 'panel-opacity', _('Background opacity'),
            _('How solid the panel colour is; used when the screen behind is blurred'),
            {lower: 0, upper: 1, step: 0.05, digits: 2}));
        panel.add(spinRow(settings, 'launcher-opacity', _('Launcher opacity'),
            _('The whole launcher, text and icons included'),
            {lower: 0.3, upper: 1, step: 0.05, digits: 2}));
        panel.add(switchRow(settings, 'show-border', _('Border'), ''));
        panel.add(spinRow(settings, 'corner-radius', _('Corner radius'), '',
            {lower: 0, upper: 32, step: 1}));
        page.add(panel);

        const layout = new Adw.PreferencesGroup({title: _('Size and position')});
        layout.add(spinRow(settings, 'width', _('Width'), _('Pixels'),
            {lower: 420, upper: 1200, step: 10}));
        layout.add(spinRow(settings, 'vertical-position', _('Distance from the top'),
            _('Percent of the monitor height'), {lower: 5, upper: 60, step: 1}));
        layout.add(spinRow(settings, 'max-rows', _('Visible rows'),
            _('The list scrolls beyond this'), {lower: 3, upper: 14, step: 1}));
        layout.add(comboRow(settings, 'density', _('Rows'), '', [
            _('Comfortable, with descriptions'),
            _('Compact'),
        ]));
        layout.add(spinRow(settings, 'entry-font-size', _('Search text size'),
            _('Points'), {lower: 11, upper: 26, step: 1}));
        layout.add(switchRow(settings, 'show-quick-keys', _('Alt + number hints'), ''));
        layout.add(switchRow(settings, 'show-footer', _('Key hint bar'), ''));
        page.add(layout);

        const backdrop = new Adw.PreferencesGroup({
            title: _('Behind the launcher'),
            description: _('Blur is drawn only while the launcher is open.'),
        });
        backdrop.add(comboRow(settings, 'backdrop-mode', _('Screen'), '', [
            _('Unchanged'),
            _('Dimmed'),
            _('Blurred and dimmed'),
        ]));
        backdrop.add(spinRow(settings, 'backdrop-dim', _('Dimming'), '',
            {lower: 0, upper: 0.8, step: 0.02, digits: 2}));
        backdrop.add(spinRow(settings, 'blur-radius', _('Blur radius'), '',
            {lower: 4, upper: 100, step: 2}));
        page.add(backdrop);

        const motion = new Adw.PreferencesGroup({title: _('Motion')});
        motion.add(switchRow(settings, 'animations', _('Animations'), ''));
        motion.add(spinRow(settings, 'animation-duration', _('Duration'),
            _('Milliseconds'), {lower: 0, upper: 500, step: 10}));
        page.add(motion);

        return page;
    }

    _toolsPage(settings, window) {
        const page = new Adw.PreferencesPage({
            title: _('Tools'),
            icon_name: 'applications-utilities-symbolic',
        });

        const projects = new Adw.PreferencesGroup({
            title: _('Projects'),
            description: _('Folders that contain .git. Type “p ” to list them; Enter opens the editor, Ctrl + Enter a terminal in the folder.'),
        });
        const projectsSwitch = switchRow(settings, 'provider-projects',
            _('Find projects'), '');
        projects.add(projectsSwitch);
        const projectRows = [
            switchRow(settings, 'projects-in-search',
                _('Show in normal results'),
                _('Without the “p ” prefix too')),
            editorRow(settings),
            spinRow(settings, 'project-depth', _('Search depth'),
                _('Levels below each project folder'), {lower: 1, upper: 5, step: 1}),
        ];
        for (const row of projectRows) {
            settings.bind('provider-projects', row, 'sensitive',
                Gio.SettingsBindFlags.GET);
            projects.add(row);
        }

        // Only meaningful while "Custom command" is the chosen editor.
        const commandRow = entryRow(settings, 'project-editor-command',
            _('Custom command (%s is the folder)'));
        const syncCommandRow = () => {
            commandRow.sensitive = settings.get_boolean('provider-projects') &&
                settings.get_string('project-editor') === 'custom';
        };
        settings.connect('changed::project-editor', syncCommandRow);
        settings.connect('changed::provider-projects', syncCommandRow);
        syncCommandRow();
        projects.add(commandRow);
        page.add(projects);

        const folders = new Adw.PreferencesGroup({title: _('Project folders')});
        addFolderRows(folders, settings, window);
        settings.bind('provider-projects', folders, 'sensitive',
            Gio.SettingsBindFlags.GET);
        page.add(folders);

        const processes = new Adw.PreferencesGroup({
            title: _('End a process'),
            description: _('Type “k ” and a name. Only your own processes are listed, never the ones your session depends on.'),
        });
        processes.add(switchRow(settings, 'provider-processes',
            _('End processes'),
            _('Enter asks the process to quit, Ctrl + Enter force-kills it')));
        const confirmRow = switchRow(settings, 'process-confirm',
            _('Ask first'), _('A second Enter is needed to confirm'));
        settings.bind('provider-processes', confirmRow, 'sensitive',
            Gio.SettingsBindFlags.GET);
        processes.add(confirmRow);
        page.add(processes);

        const ssh = new Adw.PreferencesGroup({
            title: _('SSH hosts'),
            description: _('Host names from ~/.ssh/config and the files it includes. Nothing else is read from them.'),
        });
        ssh.add(switchRow(settings, 'provider-ssh',
            _('Connect to SSH hosts'),
            _('Type “s ” to list them; Enter opens a terminal running ssh')));
        page.add(ssh);

        const terminal = new Adw.PreferencesGroup({
            title: _('Terminal'),
            description: _('Used for projects and SSH hosts. Leave empty to use the installed terminal, or write the command the program is added to, for example “ptyxis --” or “kgx -e”.'),
        });
        terminal.add(entryRow(settings, 'terminal-command', _('Terminal command')));
        page.add(terminal);

        return page;
    }

    _searchPage(settings, window) {
        const page = new Adw.PreferencesPage({
            title: _('Search'),
            icon_name: 'system-search-symbolic',
        });

        const sources = new Adw.PreferencesGroup({
            title: _('Sources'),
            description: _('Applications are always searched.'),
        });
        sources.add(switchRow(settings, 'provider-windows',
            _('Open windows'), _('Switch to a window by its title')));
        sources.add(switchRow(settings, 'provider-calculator',
            _('Calculator'), _('Type 12 * (3 + 4) or 20% of 150; Enter copies the result')));
        sources.add(switchRow(settings, 'provider-system-actions',
            _('System actions'), _('Lock, log out, suspend, power off, screenshot')));
        sources.add(switchRow(settings, 'provider-commands',
            _('Commands'), _('Start the query with > to run a command')));
        sources.add(switchRow(settings, 'prefix-filters',
            _('Prefix filters'),
            _('“a ” apps, “w ” windows, “f ” files, “=” calculator')));
        sources.add(spinRow(settings, 'max-local-results', _('Results per query'),
            _('Apps, windows and actions together'), {lower: 3, upper: 20, step: 1}));
        page.add(sources);

        const remote = new Adw.PreferencesGroup({
            title: _('GNOME search providers'),
            description: _('Files, Settings, Characters and the other providers switched on in Settings → Search.'),
        });
        remote.add(switchRow(settings, 'provider-remote', _('Use search providers'), ''));
        remote.add(spinRow(settings, 'remote-max-results', _('Results per provider'), '',
            {lower: 1, upper: 8, step: 1}));
        page.add(remote);

        const providers = listSearchProviders();
        if (providers.length > 0) {
            const expander = new Adw.ExpanderRow({
                title: _('Providers'),
                subtitle: _('Switching one off here leaves it on in the overview'),
            });
            for (const provider of providers)
                expander.add_row(providerRow(settings, provider));
            settings.bind('provider-remote', expander, 'sensitive',
                Gio.SettingsBindFlags.GET);
            remote.add(expander);
        }

        const clipboard = new Adw.PreferencesGroup({
            title: _('Clipboard history'),
            description: _('Text only, kept in memory until you log out. Entries marked secret by a password manager are skipped.'),
        });
        clipboard.add(switchRow(settings, 'provider-clipboard',
            _('Remember copied text'),
            _('Type “c ” to list it; Enter copies, Ctrl + Enter pastes')));
        clipboard.add(spinRow(settings, 'clipboard-history-size', _('Entries kept'), '',
            {lower: 5, upper: 100, step: 5}));
        const forgetRow = new Adw.ActionRow({title: _('Forget copied text')});
        const forget = new Gtk.Button({label: _('Clear'), valign: Gtk.Align.CENTER});
        forget.add_css_class('destructive-action');
        forget.connect('clicked', () => {
            settings.set_int('clipboard-reset', settings.get_int('clipboard-reset') + 1);
            window.add_toast(new Adw.Toast({title: _('Clipboard history cleared')}));
        });
        forgetRow.add_suffix(forget);
        clipboard.add(forgetRow);
        page.add(clipboard);

        const web = new Adw.PreferencesGroup({title: _('Web')});
        web.add(switchRow(settings, 'provider-web',
            _('Web search'), _('Offer to search the web as the last row')));
        web.add(entryRow(settings, 'web-search-url',
            _('Search address (%s is the query)')));
        page.add(web);

        const learning = new Adw.PreferencesGroup({
            title: _('Ranking'),
            description: _('Picks are remembered in a file on this computer only.'),
        });
        learning.add(switchRow(settings, 'learn-from-usage',
            _('Learn from what I pick'),
            _('Results you open often, and for the same query, rank higher')));
        const clearRow = new Adw.ActionRow({title: _('Forget picks')});
        const clear = new Gtk.Button({
            label: _('Clear'),
            valign: Gtk.Align.CENTER,
        });
        clear.add_css_class('destructive-action');
        clear.connect('clicked', () => {
            settings.set_int('history-reset', settings.get_int('history-reset') + 1);
            window.add_toast(new Adw.Toast({title: _('Pick history cleared')}));
        });
        clearRow.add_suffix(clear);
        learning.add(clearRow);
        page.add(learning);

        return page;
    }
}
