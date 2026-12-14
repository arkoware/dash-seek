// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

// The floating panel. It owns every actor it shows and takes input with a
// regular modal grab (the same mechanism as the Alt+F2 dialog), so nothing in
// the overview is moved, patched or borrowed.

const REMOTE_DEBOUNCE_MS = 120;
const BLUR_EFFECT_NAME = 'dash-seek-blur';
const QUICK_KEYS = 9;

const DENSITY = [
    {name: 'comfortable', icon: 32, row: 52},
    {name: 'compact', icon: 24, row: 40},
];
const HEADER_HEIGHT = 30;
const LIST_PADDING = 16;

const BackdropMode = {NONE: 0, DIM: 1, BLUR: 2};
const MonitorMode = {FOCUSED: 0, POINTER: 1, PRIMARY: 2};
const ColorScheme = {AUTO: 0, DARK: 1, LIGHT: 2};

const KIND_LABELS = {
    app: () => _('Application'),
    window: () => _('Open window'),
    action: () => _('System action'),
    calc: () => _('Calculator'),
    url: () => _('Link'),
    command: () => _('Command'),
    web: () => _('Web search'),
    clip: () => _('Clipboard'),
    project: () => _('Project'),
    process: () => _('Process'),
    ssh: () => _('SSH host'),
};

function parseColor(text) {
    const match = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(text ?? '');
    if (!match)
        return null;
    return match.slice(1, 4).map(n => Math.min(255, Number(n)));
}

export class Launcher {
    constructor(settings, engine, history) {
        this._settings = settings;
        this._engine = engine;
        this._history = history;
        this._engine.onChanged = () => this._refreshLocal();

        this._open = false;
        this._grab = null;
        this._backdrop = null;
        this._rows = [];
        this._selected = null;
        this._userNavigated = false;
        this._query = '';
        this._local = [];
        this._suggestions = [];
        this._remote = new Map();
        this._web = null;
        this._remoteDebounceId = 0;
        this._activateId = 0;
        this._pointer = [0, 0];
        this._density = DENSITY[0];
        this._animate = true;
        this._duration = 140;
    }

    get isOpen() {
        return this._open;
    }

    /** Builds the (hidden) interface ahead of the first open. */
    warmUp() {
        this._build();
    }

    // ------------------------------------------------------------ building

    _build() {
        if (this._backdrop)
            return;

        this._backdrop = new St.Widget({
            name: 'dashSeekBackdrop',
            style_class: 'dash-seek-backdrop',
            reactive: true,
            visible: false,
        });
        // Holds live copies of everything else on screen, blurred as a whole
        // (see _fillBlurLayer).
        this._blurLayer = new St.Widget({
            style_class: 'dash-seek-blur-layer',
            clip_to_allocation: true,
        });
        this._dimLayer = new St.Widget({style_class: 'dash-seek-dim-layer'});
        this._backdrop.add_child(this._blurLayer);
        this._backdrop.add_child(this._dimLayer);

        this._panel = new St.BoxLayout({
            style_class: 'dash-seek-panel',
            orientation: Clutter.Orientation.VERTICAL,
            reactive: true,
        });
        this._backdrop.add_child(this._panel);

        const header = new St.BoxLayout({style_class: 'dash-seek-header'});
        header.add_child(new St.Icon({
            icon_name: 'system-search-symbolic',
            style_class: 'dash-seek-search-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
        this._entry = new St.Entry({
            style_class: 'dash-seek-entry',
            hint_text: _('Search apps, windows and more…'),
            can_focus: true,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        header.add_child(this._entry);
        // Names the active prefix filter ("Windows", "Clipboard", …).
        this._chip = new St.Label({
            style_class: 'dash-seek-chip',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        header.add_child(this._chip);
        this._panel.add_child(header);

        this._separator = new St.Widget({
            style_class: 'dash-seek-separator',
            x_expand: true,
        });
        this._panel.add_child(this._separator);

        this._list = new St.BoxLayout({
            style_class: 'dash-seek-list',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
        });
        this._scroll = new St.ScrollView({
            style_class: 'dash-seek-scroll',
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.AUTOMATIC,
            overlay_scrollbars: true,
            x_expand: true,
            child: this._list,
        });
        this._panel.add_child(this._scroll);

        this._footer = new St.BoxLayout({style_class: 'dash-seek-footer'});
        this._footerKind = new St.Label({
            style_class: 'dash-seek-footer-kind',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._footerHints = new St.Label({
            style_class: 'dash-seek-footer-hints',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._footer.add_child(this._footerKind);
        this._footer.add_child(this._footerHints);
        this._panel.add_child(this._footer);

        // Keys are taken in the capture phase, before the text field sees them.
        this._keyController = new Clutter.KeyController();
        this._keyController.connect('key-press',
            () => this._onKeyPress(this._keyController));
        this._entry.add_action_full(
            'dash-seek-keys', Clutter.EventPhase.CAPTURE, this._keyController);

        // Safety net for the rare case the text field is not focused.
        this._backdropKeyController = new Clutter.KeyController();
        this._backdropKeyController.connect('key-press', () => {
            const [, symbol] = this._backdropKeyController.get_key();
            if (symbol === Clutter.KEY_Escape) {
                this.close();
                return Clutter.EVENT_STOP;
            }
            this._entry.grab_key_focus();
            return Clutter.EVENT_PROPAGATE;
        });
        this._backdrop.add_action(this._backdropKeyController);

        this._outsideClick = new Clutter.ClickGesture();
        this._outsideClick.connect('may-recognize', () => {
            const coords = this._outsideClick.get_coords_abs();
            const [x, y] = this._panel.get_transformed_position();
            const [width, height] = this._panel.get_transformed_size();
            const inside = coords.x >= x && coords.x <= x + width &&
                coords.y >= y && coords.y <= y + height;
            return !inside;
        });
        this._outsideClick.connect('recognize', () => this.close());
        this._backdrop.add_action(this._outsideClick);

        this._entry.clutter_text.connectObject(
            'text-changed', () => this._onQueryChanged(), this);

        Main.uiGroup.add_child(this._backdrop);
    }

    // ------------------------------------------------------------ settings

    _resolveScheme(customColor) {
        const scheme = this._settings.get_int('color-scheme');
        if (scheme === ColorScheme.DARK)
            return 'dark';
        if (scheme === ColorScheme.LIGHT)
            return 'light';
        if (customColor) {
            const [r, g, b] = customColor;
            return 0.299 * r + 0.587 * g + 0.114 * b > 150 ? 'light' : 'dark';
        }
        try {
            return Main.getStyleVariant() === 'light' ? 'light' : 'dark';
        } catch {
            return 'dark';
        }
    }

    _applySettings(monitor) {
        const s = this._settings;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);

        this._animate = s.get_boolean('animations');
        this._duration = s.get_int('animation-duration');
        this._density = DENSITY[s.get_int('density')] ?? DENSITY[0];
        this._showQuickKeys = s.get_boolean('show-quick-keys');
        this._showFooter = s.get_boolean('show-footer');
        this._escapeClears = s.get_boolean('escape-clears-first');
        this._maxRows = s.get_int('max-rows');
        this._history.enabled = s.get_boolean('learn-from-usage');

        // Colours
        const custom = s.get_boolean('use-custom-background')
            ? parseColor(s.get_string('background-color')) : null;
        const scheme = this._resolveScheme(custom);
        const light = scheme === 'light';
        const [r, g, b] = custom ?? (light ? [250, 250, 251] : [34, 34, 38]);
        // Translucency only reads well over a blurred screen; over a sharp
        // one the windows behind would show through the text.
        const blurred = s.get_int('backdrop-mode') === BackdropMode.BLUR;
        // The whole panel, contents included; "panel-opacity" below only
        // thins its background colour.
        this._panel.opacity = Math.round(s.get_double('launcher-opacity') * 255);

        const opacity = (blurred
            ? s.get_double('panel-opacity')
            : Math.max(s.get_double('panel-opacity'), 0.97)).toFixed(2);
        const radius = s.get_int('corner-radius');
        const border = s.get_boolean('show-border')
            ? `border: 1px solid ${light ? 'rgba(0,0,0,0.12)' : 'rgba(255,255,255,0.12)'};`
            : 'border: 0px;';

        for (const name of ['light', 'dark', 'comfortable', 'compact'])
            this._panel.remove_style_class_name(`dash-seek-${name}`);
        this._panel.add_style_class_name(`dash-seek-${scheme}`);
        this._panel.add_style_class_name(`dash-seek-${this._density.name}`);
        this._panel.style =
            `background-color: rgba(${r},${g},${b},${opacity});` +
            `border-radius: ${radius}px; ${border}`;
        this._entry.style = `font-size: ${s.get_int('entry-font-size')}pt;`;

        // Geometry: horizontally centred, fixed distance from the top so the
        // text field never moves while the result list grows and shrinks.
        const width = Math.min(
            s.get_int('width') * scaleFactor, monitor.width - 48 * scaleFactor);
        const top = Math.round(monitor.height * s.get_int('vertical-position') / 100);
        this._backdrop.set_position(monitor.x, monitor.y);
        this._backdrop.set_size(monitor.width, monitor.height);
        this._blurLayer.set_size(monitor.width, monitor.height);
        this._dimLayer.set_size(monitor.width, monitor.height);
        this._panel.set_width(width);
        this._panel.set_position(Math.round((monitor.width - width) / 2), top);

        const available = (monitor.height - top) / scaleFactor - 140;
        const wanted = this._maxRows * this._density.row + HEADER_HEIGHT + LIST_PADDING;
        const maxHeight = Math.max(this._density.row * 2, Math.min(wanted, available));
        this._scroll.style = `max-height: ${Math.round(maxHeight)}px;`;

        // Backdrop
        const mode = s.get_int('backdrop-mode');
        const dim = s.get_double('backdrop-dim');
        this._blurLayer.remove_effect_by_name(BLUR_EFFECT_NAME);
        this._blurLayer.destroy_all_children();
        this._blurLayer.visible = mode === BackdropMode.BLUR;
        if (mode === BackdropMode.BLUR) {
            this._fillBlurLayer(monitor);
            this._blurLayer.add_effect_with_name(BLUR_EFFECT_NAME, new Shell.BlurEffect({
                radius: s.get_int('blur-radius') * scaleFactor,
                brightness: 1,
                mode: Shell.BlurMode.ACTOR,
            }));
        }
        this._dimLayer.visible = mode !== BackdropMode.NONE && dim > 0;
        this._dimLayer.style = `background-color: rgba(0,0,0,${dim.toFixed(2)});`;
    }

    // The blur is applied to copies of the screen's layers (wallpaper and
    // windows, top bar, docks) rather than to "whatever is behind". Blurring
    // what is behind reads back pixels already on screen, and after a partial
    // redraw those include the launcher itself, which left ghost rectangles
    // behind whenever the panel changed size.
    _fillBlurLayer(monitor) {
        for (const layer of Main.uiGroup.get_children()) {
            // Size is no guide here: the layer that holds the wallpaper and
            // all windows is a plain group that reports 0 x 0.
            if (layer === this._backdrop || !layer.visible)
                continue;

            const clone = new Clutter.Clone({source: layer});
            clone.set_position(layer.x - monitor.x, layer.y - monitor.y);
            this._blurLayer.add_child(clone);
        }
    }

    _pickMonitor() {
        const layout = Main.layoutManager;
        const mode = this._settings.get_int('monitor-mode');
        let monitor = null;

        if (mode === MonitorMode.FOCUSED) {
            monitor = layout.monitors[global.display.get_current_monitor()];
        } else if (mode === MonitorMode.POINTER) {
            const [x, y] = global.get_pointer();
            monitor = layout.monitors.find(m =>
                x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + m.height);
        }
        return monitor ?? layout.primaryMonitor ?? layout.monitors[0] ?? null;
    }

    // -------------------------------------------------------- open / close

    toggle() {
        if (this._open)
            this.close();
        else
            this.open();
    }

    open() {
        if (this._open)
            return;

        const monitor = this._pickMonitor();
        if (!monitor)
            return;

        this._build();
        this._applySettings(monitor);
        this._engine.prepare();

        this._query = '';
        this._filter = null;
        this._filterTerm = '';
        this._local = [];
        this._web = null;
        this._remote.clear();
        this._userNavigated = false;
        this._suggestions = this._settings.get_boolean('show-suggestions')
            ? this._engine.suggestions(this._maxRows) : [];

        this._backdrop.remove_all_transitions();
        this._panel.remove_all_transitions();
        Main.uiGroup.set_child_above_sibling(this._backdrop, null);
        this._backdrop.show();

        try {
            this._grab = Main.pushModal(this._backdrop, {
                actionMode: Shell.ActionMode.POPUP,
            });
        } catch (error) {
            console.warn(`Dash Seek: could not take input: ${error.message}`);
            this._grab = null;
        }
        if (!this._grab) {
            this._backdrop.hide();
            return;
        }

        this._open = true;
        // Rows left by an interrupted close may have been built with other settings.
        this._clearRows();
        this._entry.set_text('');
        this._entry.grab_key_focus();
        this._render();

        const reduced = St.Settings.get().reducedMotion === St.ReducedMotion?.REDUCE;
        if (this._animate && this._duration > 0) {
            this._backdrop.opacity = 0;
            this._backdrop.ease({
                opacity: 255,
                duration: this._duration,
                mode: Clutter.AnimationMode.EASE_OUT_QUAD,
            });
            if (!reduced) {
                this._panel.set_pivot_point(0.5, 0);
                this._panel.set_scale(0.97, 0.97);
                this._panel.translation_y = -10;
                this._panel.ease({
                    scale_x: 1,
                    scale_y: 1,
                    translation_y: 0,
                    duration: this._duration,
                    mode: Clutter.AnimationMode.EASE_OUT_CUBIC,
                });
            }
        } else {
            this._resetTransforms();
        }
    }

    _resetTransforms() {
        this._backdrop.opacity = 255;
        this._panel.set_scale(1, 1);
        this._panel.translation_y = 0;
    }

    /**
     * @param {boolean} [immediately] - skip the fade (used when disabling)
     */
    close(immediately = false) {
        if (!this._open)
            return;
        this._open = false;

        this._engine.cancelRemote();
        this._clearRemoteDebounce();

        // Give input back first, so whatever gets launched or focused next is
        // not held up by the fade-out.
        if (this._grab) {
            try {
                Main.popModal(this._grab);
            } catch (error) {
                console.warn(`Dash Seek: ${error.message}`);
            }
            this._grab = null;
        }

        this._backdrop.remove_all_transitions();
        this._panel.remove_all_transitions();

        const finish = () => {
            this._backdrop.hide();
            this._resetTransforms();
            this._clearRows();
            // Stop mirroring the screen while the launcher is hidden.
            this._blurLayer.destroy_all_children();
        };

        if (!immediately && this._animate && this._duration > 0) {
            this._backdrop.ease({
                opacity: 0,
                duration: Math.round(this._duration * 0.7),
                mode: Clutter.AnimationMode.EASE_IN_QUAD,
                onStopped: finished => {
                    // Reopened mid-fade: open() already took over.
                    if (finished && !this._open)
                        finish();
                },
            });
        } else {
            finish();
        }
    }

    // ---------------------------------------------------------------- query

    _clearRemoteDebounce() {
        if (this._remoteDebounceId) {
            GLib.source_remove(this._remoteDebounceId);
            this._remoteDebounceId = 0;
        }
    }

    _onQueryChanged() {
        if (!this._open)
            return;

        // Only leading space is dropped here: "w " (with the space) is a filter.
        const query = this._entry.get_text().trimStart();
        if (query === this._query)
            return;

        this._query = query;
        const parsed = this._engine.parse(query);
        this._filter = parsed.filter;
        this._filterTerm = parsed.term;
        this._userNavigated = false;
        this._local = query ? this._engine.searchLocal(query) : [];
        this._web = query ? this._engine.webResult(query) : null;

        this._engine.cancelRemote();
        this._clearRemoteDebounce();

        if (this._engine.wantsRemote(query)) {
            // Keep the previous sections on screen until the new answers are
            // in; clearing them on every keystroke makes the list jump.
            for (const section of this._remote.values())
                section.stale = true;

            this._remoteDebounceId = GLib.timeout_add(
                GLib.PRIORITY_DEFAULT, REMOTE_DEBOUNCE_MS, () => {
                    this._remoteDebounceId = 0;
                    this._startRemoteSearch(query);
                    return GLib.SOURCE_REMOVE;
                });
        } else {
            this._remote.clear();
        }

        this._render();
    }

    // Runs the local search again for the same text: a source has new data,
    // or a row changed what it shows.
    _refreshLocal() {
        if (!this._open)
            return;
        this._local = this._query ? this._engine.searchLocal(this._query) : [];
        this._render();
    }

    _startRemoteSearch(query) {
        this._engine.searchRemote(query, (index, section) => {
            if (!this._open || query !== this._query)
                return;
            if (section)
                this._remote.set(index, {...section, stale: false});
            else if (!this._remote.delete(index))
                return;
            this._render();
        }, () => {
            if (!this._open || query !== this._query)
                return;
            let dropped = false;
            for (const [index, section] of this._remote) {
                if (section.stale) {
                    this._remote.delete(index);
                    dropped = true;
                }
            }
            if (dropped)
                this._render();
        });
    }

    // ------------------------------------------------------------ rendering

    _clearRows() {
        this._selected = null;
        this._rows = [];
        this._list?.destroy_all_children();
    }

    _createHeader(text) {
        const label = new St.Label({
            text,
            style_class: 'dash-seek-section-header',
            x_expand: true,
        });
        label.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        label.headerText = text;
        return label;
    }

    // What makes a row look the way it does. Two results with the same
    // signature can share one row actor.
    _signature(result) {
        return `${result.key}\n${result.title}\n${result.subtitle}\n${result.badge}`;
    }

    _createRow(result) {
        const row = new St.BoxLayout({
            style_class: 'dash-seek-row',
            reactive: true,
            track_hover: true,
            x_expand: true,
        });
        row.signature = this._signature(result);

        let icon = null;
        try {
            icon = result.createIcon(this._density.icon);
        } catch (error) {
            console.warn(`Dash Seek: icon failed: ${error.message}`);
        }
        row.add_child(new St.Bin({
            style_class: 'dash-seek-row-icon',
            y_align: Clutter.ActorAlign.CENTER,
            child: icon ?? new St.Icon({
                icon_name: 'application-x-executable-symbolic',
                icon_size: this._density.icon,
            }),
        }));

        const text = new St.BoxLayout({
            style_class: 'dash-seek-row-text',
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        const title = new St.Label({
            text: result.title,
            style_class: 'dash-seek-row-title',
        });
        title.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        text.add_child(title);
        if (result.subtitle && this._density.name === 'comfortable') {
            const subtitle = new St.Label({
                text: result.subtitle,
                style_class: 'dash-seek-row-subtitle',
            });
            subtitle.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            text.add_child(subtitle);
        }
        row.add_child(text);

        if (result.badge) {
            row.add_child(new St.Label({
                text: result.badge,
                style_class: 'dash-seek-row-badge',
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }

        if (this._showQuickKeys) {
            row.keyLabel = new St.Label({
                style_class: 'dash-seek-row-key',
                y_align: Clutter.ActorAlign.CENTER,
            });
            row.add_child(row.keyLabel);
        }

        const click = new Clutter.ClickGesture();
        click.connect('recognize', () => {
            const control =
                (click.get_state() & Clutter.ModifierType.CONTROL_MASK) !== 0;
            this._activateLater(row, control);
        });
        row.add_action(click);

        // Hover selects only when the pointer really moved: a list that
        // appears under a resting pointer must not steal the selection.
        row.connect('notify::hover', () => {
            if (!row.hover)
                return;
            const [x, y] = global.get_pointer();
            if (x === this._pointer[0] && y === this._pointer[1])
                return;
            this._userNavigated = true;
            this._select(row, false);
        });

        return row;
    }

    // The list as it should look now: headers, rows and, when there is
    // nothing to show, one line of text.
    _collectItems() {
        const items = [];
        const row = (result, kindLabel) => items.push({result, kindLabel});

        if (!this._query) {
            if (this._suggestions.length > 0) {
                items.push({header: _('Suggested')});
                for (const result of this._suggestions)
                    row(result, KIND_LABELS.app());
            }
            return items;
        }

        for (const result of this._local)
            row(result, KIND_LABELS[result.kind]?.() ?? '');

        const indexes = [...this._remote.keys()].sort((a, b) => a - b);
        for (const index of indexes) {
            const section = this._remote.get(index);
            items.push({header: section.title});
            for (const result of section.results)
                row(result, section.title);
        }

        if (this._web)
            row(this._web, KIND_LABELS.web());

        if (items.length === 0) {
            const waiting = this._filter?.id === 'files' && this._filterTerm.length < 2;
            const idle = this._filter && (!this._filterTerm || waiting);
            items.push({empty: idle ? this._filter.placeholder() : _('No results')});
        }
        return items;
    }

    // Brings the list in line with the current results. Rows and headers that
    // are still wanted are kept and moved into place; only what is new gets
    // built, and only what is gone gets destroyed. Typing one more letter
    // usually keeps most of the list, so most of it is not rebuilt.
    _render() {
        const previousKey = this._userNavigated ? this._selected?.result.key : null;
        this._selected?.remove_style_pseudo_class('selected');
        this._selected = null;

        const [x, y] = global.get_pointer();
        this._pointer = [x, y];

        const oldRows = new Map();
        const oldHeaders = new Map();
        for (const child of this._list.get_children()) {
            if (child.signature)
                oldRows.set(child.signature, child);
            else if (child.headerText)
                oldHeaders.set(child.headerText, child);
        }

        const items = this._collectItems();
        const kept = new Set();
        this._rows = [];

        items.forEach((item, position) => {
            let actor;
            if (item.result) {
                const signature = this._signature(item.result);
                actor = oldRows.get(signature);
                if (!actor || kept.has(actor))
                    actor = this._createRow(item.result);
                // Results are rebuilt on every search; the row must act on the
                // current one.
                actor.result = item.result;
                actor.kindLabel = item.kindLabel;
                if (actor.keyLabel) {
                    const index = this._rows.length;
                    actor.keyLabel.text = index < QUICK_KEYS ? `Alt ${index + 1}` : '';
                }
                this._rows.push(actor);
            } else if (item.header) {
                actor = oldHeaders.get(item.header);
                if (!actor || kept.has(actor))
                    actor = this._createHeader(item.header);
            } else {
                actor = new St.Label({
                    text: item.empty,
                    style_class: 'dash-seek-empty',
                    x_expand: true,
                    x_align: Clutter.ActorAlign.CENTER,
                });
            }

            kept.add(actor);
            if (actor.get_parent() !== this._list)
                this._list.insert_child_at_index(actor, position);
            else if (this._list.get_child_at_index(position) !== actor)
                this._list.set_child_at_index(actor, position);
        });

        for (const child of this._list.get_children()) {
            if (!kept.has(child))
                child.destroy();
        }

        this._chip.visible = Boolean(this._filter);
        if (this._filter)
            this._chip.text = this._filter.label();

        const hasContent = items.length > 0;
        this._separator.visible = hasContent;
        this._scroll.visible = hasContent;
        this._footer.visible = this._showFooter && this._rows.length > 0;

        const keep = previousKey
            ? this._rows.find(row => row.result.key === previousKey) : null;
        if (keep) {
            this._select(keep, false);
        } else {
            this._userNavigated = false;
            this._scroll.vadjustment.value = 0;
            this._select(this._rows[0] ?? null, false);
        }
    }

    _select(row, scroll) {
        if (this._selected !== row) {
            this._selected?.remove_style_pseudo_class('selected');
            this._selected = row;
            row?.add_style_pseudo_class('selected');
        }
        if (!row)
            return;

        const {hint, altHint} = row.result;
        const hints = [`↵  ${hint}`];
        if (altHint)
            hints.push(`Ctrl ↵  ${altHint}`);
        hints.push(`Esc  ${_('Close')}`);
        this._footerKind.text = row.kindLabel ?? '';
        this._footerHints.text = hints.join('      ');

        if (scroll)
            this._scrollTo(row);
    }

    _scrollTo(row) {
        const adjustment = this._scroll.vadjustment;
        const index = this._rows.indexOf(row);

        if (index === 0) {
            adjustment.value = adjustment.lower;
            return;
        }
        if (index === this._rows.length - 1) {
            adjustment.value = adjustment.upper - adjustment.page_size;
            return;
        }

        const box = row.get_allocation_box();
        if (box.y1 < adjustment.value)
            adjustment.value = box.y1;
        else if (box.y2 > adjustment.value + adjustment.page_size)
            adjustment.value = box.y2 - adjustment.page_size;
    }

    _moveSelection(delta, wrap) {
        const count = this._rows.length;
        if (count === 0)
            return;

        const current = this._rows.indexOf(this._selected);
        let next = current + delta;
        if (wrap)
            next = (next + count) % count;
        else
            next = Math.max(0, Math.min(count - 1, next));

        this._userNavigated = true;
        this._select(this._rows[next], true);
    }

    // ----------------------------------------------------------- activation

    // Clicks are acted on from an idle callback, never from inside the click
    // gesture that is still being dispatched.
    _activateLater(row, alternate) {
        if (this._activateId)
            return;
        this._activateId = GLib.idle_add(GLib.PRIORITY_DEFAULT, () => {
            this._activateId = 0;
            if (this._open && this._rows.includes(row))
                this._activate(row, alternate);
            return GLib.SOURCE_REMOVE;
        });
    }

    _activate(row, alternate) {
        const {result} = row;
        const query = this._engine.historyKey(this._query);

        // A row that only asks for confirmation acts in place.
        if (result.keepOpen) {
            try {
                result.activate(alternate);
            } catch (error) {
                console.error(`Dash Seek: "${result.title}" failed: ${error.message}`);
            }
            this._userNavigated = true;
            this._refreshLocal();
            return;
        }

        this.close();

        if (!result.noHistory)
            this._history.record(query, result.key);

        try {
            result.activate(alternate);
        } catch (error) {
            console.error(`Dash Seek: could not open "${result.title}": ${error.message}`);
            Main.notifyError(_('Dash Seek'), error.message);
        }
    }

    // ----------------------------------------------------------------- keys

    _onKeyPress(controller) {
        const [, symbol] = controller.get_key();
        const [, pressed, latched] = controller.get_state();
        const state = pressed | latched;
        const control = (state & Clutter.ModifierType.CONTROL_MASK) !== 0;
        const shift = (state & Clutter.ModifierType.SHIFT_MASK) !== 0;
        const alt = (state & Clutter.ModifierType.MOD1_MASK) !== 0;

        switch (symbol) {
        case Clutter.KEY_Escape:
            if (this._escapeClears && this._entry.get_text() !== '')
                this._entry.set_text('');
            else
                this.close();
            return Clutter.EVENT_STOP;

        case Clutter.KEY_Return:
        case Clutter.KEY_KP_Enter:
        case Clutter.KEY_ISO_Enter:
            if (this._selected)
                this._activate(this._selected, control);
            return Clutter.EVENT_STOP;

        case Clutter.KEY_Down:
            this._moveSelection(1, true);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Up:
            this._moveSelection(-1, true);
            return Clutter.EVENT_STOP;

        case Clutter.KEY_Tab:
            this._moveSelection(shift ? -1 : 1, true);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_ISO_Left_Tab:
            this._moveSelection(-1, true);
            return Clutter.EVENT_STOP;

        case Clutter.KEY_Page_Down:
            this._moveSelection(5, false);
            return Clutter.EVENT_STOP;
        case Clutter.KEY_Page_Up:
            this._moveSelection(-5, false);
            return Clutter.EVENT_STOP;
        }

        if (control && !alt) {
            switch (symbol) {
            case Clutter.KEY_n:
            case Clutter.KEY_j:
                this._moveSelection(1, true);
                return Clutter.EVENT_STOP;
            case Clutter.KEY_p:
            case Clutter.KEY_k:
                this._moveSelection(-1, true);
                return Clutter.EVENT_STOP;
            }
        }

        if (alt && !control && symbol >= Clutter.KEY_1 && symbol <= Clutter.KEY_9) {
            const row = this._rows[symbol - Clutter.KEY_1];
            if (row)
                this._activate(row, false);
            return Clutter.EVENT_STOP;
        }

        return Clutter.EVENT_PROPAGATE;
    }

    // -------------------------------------------------------------- destroy

    destroy() {
        this.close(true);
        this._clearRemoteDebounce();
        if (this._activateId) {
            GLib.source_remove(this._activateId);
            this._activateId = 0;
        }
        if (this._backdrop) {
            this._entry.clutter_text.disconnectObject(this);
            this._backdrop.destroy();
            this._backdrop = null;
        }
        this._rows = [];
        this._selected = null;
        this._remote.clear();
        this._settings = null;
        this._engine.onChanged = null;
        this._engine = null;
        this._history = null;
    }
}
