// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {normalize, matchScore} from './fuzzy.js';

// Text clipboard history, reached with the "c " prefix.
//
// Kept in memory only: nothing is written to disk, and it is gone at log out.
// Entries a password manager marks as secret are never recorded.

const MAX_CHARS = 200_000;
const SEARCHED_CHARS = 2000;
const PREVIEW_CHARS = 160;
const MAX_RESULTS = 30;
const PASTE_DELAY_MS = 150;
const PASSWORD_HINT = 'x-kde-passwordManagerHint';

// The shell disables extensions while the screen is locked and enables them
// again afterwards. The history is parked here across that gap, and only then.
let retainedEntries = null;

function describeAge(time) {
    const minutes = Math.floor((Date.now() - time) / 60000);
    if (minutes < 1)
        return _('Just now');
    if (minutes < 60)
        return _('%d min ago').replace('%d', minutes);
    const hours = Math.floor(minutes / 60);
    if (hours < 24)
        return _('%d h ago').replace('%d', hours);
    return _('%d d ago').replace('%d', Math.floor(hours / 24));
}

export class ClipboardHistory {
    constructor(settings) {
        this._settings = settings;
        this._entries = retainedEntries ?? [];
        retainedEntries = null;
        this._selection = global.display.get_selection();
        this._watching = false;
        this._destroyed = false;
        this._pasteId = 0;
        this._keyboard = null;

        this._settings.connectObject(
            'changed::provider-clipboard', () => this._sync(),
            'changed::clipboard-history-size', () => this._trim(),
            'changed::clipboard-reset', () => this.clear(),
            this);
        this._sync();
    }

    get enabled() {
        return this._watching;
    }

    _sync() {
        const wanted = this._settings.get_boolean('provider-clipboard');
        if (wanted === this._watching)
            return;

        this._watching = wanted;
        if (wanted) {
            this._selection.connectObject('owner-changed', (_selection, type, source) => {
                if (type === Meta.SelectionType.SELECTION_CLIPBOARD && source)
                    this._capture();
            }, this);
        } else {
            this._selection.disconnectObject(this);
            this._entries = [];
        }
    }

    _capture() {
        const clipboard = St.Clipboard.get_default();
        try {
            const types = clipboard.get_mimetypes(St.ClipboardType.CLIPBOARD);
            if (types.includes(PASSWORD_HINT))
                return;
        } catch {
            // no type list: treat as ordinary content
        }

        clipboard.get_text(St.ClipboardType.CLIPBOARD, (_clipboard, text) => {
            if (this._destroyed || !this._watching)
                return;
            if (!text || text.length > MAX_CHARS || !text.trim())
                return;

            const existing = this._entries.findIndex(entry => entry.text === text);
            if (existing >= 0)
                this._entries.splice(existing, 1);
            this._entries.unshift({text, time: Date.now(), searchable: null});
            this._trim();
        });
    }

    _trim() {
        const limit = this._settings.get_int('clipboard-history-size');
        if (this._entries.length > limit)
            this._entries.length = limit;
    }

    clear() {
        this._entries = [];
    }

    /**
     * @param {string} term - what follows the "c " prefix; empty lists everything
     * @returns {object[]} launcher results, best first
     */
    search(term) {
        const query = normalize(term).replace(/\s+/g, ' ').trim();

        let matches = this._entries.map((entry, index) => ({entry, index, score: 1}));
        if (query) {
            for (const match of matches) {
                match.entry.searchable ??= normalize(
                    match.entry.text.slice(0, SEARCHED_CHARS)).replace(/\s+/g, ' ').trim();
                match.score = matchScore(query, match.entry.searchable, false);
            }
            matches = matches.filter(match => match.score > 0);
            matches.sort((a, b) => b.score - a.score || a.index - b.index);
        }

        return matches.slice(0, MAX_RESULTS).map(({entry}) => this._result(entry));
    }

    _result(entry) {
        const {text} = entry;
        const preview = text.trim().replace(/\s+/g, ' ').slice(0, PREVIEW_CHARS);
        const lines = text.trim().split('\n').length;
        const size = lines > 1
            ? _('%d lines').replace('%d', lines)
            : _('%d characters').replace('%d', text.length);

        return {
            key: `clip:${entry.time}`,
            kind: 'clip',
            title: preview,
            subtitle: `${describeAge(entry.time)} · ${size}`,
            badge: '',
            score: 0,
            noHistory: true,
            createIcon: size_ => new St.Icon({
                icon_name: 'edit-paste-symbolic',
                icon_size: size_,
                style_class: 'dash-seek-symbolic-icon',
            }),
            hint: _('Copy'),
            altHint: _('Paste'),
            activate: alternate => {
                St.Clipboard.get_default().set_text(St.ClipboardType.CLIPBOARD, text);
                if (alternate)
                    this._pasteSoon();
            },
        };
    }

    // Sends Ctrl+V to the window that gets the focus back once the launcher
    // has closed.
    _pasteSoon() {
        if (this._pasteId)
            GLib.source_remove(this._pasteId);
        this._pasteId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, PASTE_DELAY_MS, () => {
            this._pasteId = 0;
            try {
                this._keyboard ??= global.stage.context.get_backend().get_default_seat()
                    .create_virtual_device(Clutter.InputDeviceType.KEYBOARD_DEVICE);
                const press = Clutter.KeyState.PRESSED;
                const release = Clutter.KeyState.RELEASED;
                const now = () => GLib.get_monotonic_time();
                this._keyboard.notify_keyval(now(), Clutter.KEY_Control_L, press);
                this._keyboard.notify_keyval(now(), Clutter.KEY_v, press);
                this._keyboard.notify_keyval(now(), Clutter.KEY_v, release);
                this._keyboard.notify_keyval(now(), Clutter.KEY_Control_L, release);
            } catch (error) {
                console.warn(`Dash Seek: could not paste: ${error.message}`);
            }
            return GLib.SOURCE_REMOVE;
        });
    }

    destroy() {
        this._destroyed = true;
        if (this._pasteId) {
            GLib.source_remove(this._pasteId);
            this._pasteId = 0;
        }
        this._keyboard = null;
        this._settings.disconnectObject(this);
        this._selection.disconnectObject(this);

        if (this._watching && Main.sessionMode.isLocked)
            retainedEntries = this._entries;
        this._entries = [];
        this._settings = null;
        this._selection = null;
    }
}
