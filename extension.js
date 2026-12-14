// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {ClipboardHistory} from './lib/clipboard.js';
import {History} from './lib/history.js';
import {Launcher} from './lib/launcher.js';
import {SearchEngine} from './lib/search.js';

const SHORTCUT_KEYS = ['shortcut-toggle', 'shortcut-toggle-secondary'];
const WARM_UP_DELAY_SECONDS = 3;

export default class DashSeekExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._history = new History();
        this._history.enabled = this._settings.get_boolean('learn-from-usage');
        this._clipboard = new ClipboardHistory(this._settings);
        this._engine = new SearchEngine(this._settings, this._history, this._clipboard);
        this._launcher = new Launcher(this._settings, this._engine, this._history);
        this._toggleId = 0;

        // Registered through the window manager, so the shell owns the grab
        // and follows changes to the setting by itself.
        for (const key of SHORTCUT_KEYS) {
            Main.wm.addKeybinding(
                key,
                this._settings,
                Meta.KeyBindingFlags.IGNORE_AUTOREPEAT,
                Shell.ActionMode.NORMAL | Shell.ActionMode.OVERVIEW | Shell.ActionMode.POPUP,
                () => this._launcher?.toggle());
        }

        this._settings.connectObject(
            'changed::show-panel-indicator', () => this._syncIndicator(),
            'changed::history-reset', () => this._history?.clear(),
            this);
        this._syncIndicator();

        Main.layoutManager.connectObject(
            'monitors-changed', () => this._launcher?.close(true), this);

        // Read the app list and search providers and build the panel once the
        // session has settled, so the first open is as quick as any other.
        this._warmUpId = GLib.timeout_add_seconds(
            GLib.PRIORITY_LOW, WARM_UP_DELAY_SECONDS, () => {
                this._warmUpId = 0;
                this._engine.prepare();
                this._launcher.warmUp();
                return GLib.SOURCE_REMOVE;
            });
    }

    disable() {
        for (const key of SHORTCUT_KEYS)
            Main.wm.removeKeybinding(key);

        Main.layoutManager.disconnectObject(this);
        this._settings.disconnectObject(this);

        if (this._toggleId) {
            GLib.source_remove(this._toggleId);
            this._toggleId = 0;
        }
        if (this._warmUpId) {
            GLib.source_remove(this._warmUpId);
            this._warmUpId = 0;
        }

        this._indicator?.destroy();
        this._indicator = null;

        this._launcher.destroy();
        this._launcher = null;
        this._engine.destroy();
        this._engine = null;
        this._clipboard.destroy();
        this._clipboard = null;
        this._history.destroy();
        this._history = null;
        this._settings = null;
    }

    _syncIndicator() {
        const wanted = this._settings.get_boolean('show-panel-indicator');
        if (wanted === Boolean(this._indicator))
            return;

        if (!wanted) {
            this._indicator.destroy();
            this._indicator = null;
            return;
        }

        const indicator = new PanelMenu.Button(0.5, _('Dash Seek'), true);
        indicator.add_child(new St.Icon({
            icon_name: 'system-search-symbolic',
            style_class: 'system-status-icon',
        }));

        const click = new Clutter.ClickGesture();
        click.connect('recognize', () => {
            // Open after the click has been fully dispatched.
            if (this._toggleId)
                return;
            this._toggleId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
                this._toggleId = 0;
                this._launcher?.toggle();
                return GLib.SOURCE_REMOVE;
            });
        });
        indicator.add_action(click);

        Main.panel.addToStatusArea(this.uuid, indicator, 0, 'right');
        this._indicator = indicator;
    }
}
