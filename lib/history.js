// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Remembers what was picked, so results the user actually opens float up.
// Stored as a small JSON file under ~/.local/state/dash-seek/.

const VERSION = 1;
const MAX_ITEMS = 400;
const MAX_QUERIES = 300;
const SAVE_DELAY_SECONDS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

export class History {
    constructor() {
        this._dir = GLib.build_filenamev([GLib.get_user_state_dir(), 'dash-seek']);
        this._file = Gio.File.new_for_path(
            GLib.build_filenamev([this._dir, 'history.json']));
        this._items = new Map();
        this._queries = new Map();
        this._saveId = 0;
        this._dirty = false;
        this._destroyed = false;
        this.enabled = true;

        this._load();
    }

    _load() {
        this._file.load_contents_async(null, (file, result) => {
            if (this._destroyed)
                return;
            try {
                const [, bytes] = file.load_contents_finish(result);
                const data = JSON.parse(new TextDecoder().decode(bytes));
                if (data?.v !== VERSION)
                    return;
                // Anything recorded before the file finished loading wins.
                for (const [id, item] of Object.entries(data.items ?? {})) {
                    if (!this._items.has(id) && Number.isFinite(item?.n))
                        this._items.set(id, {n: item.n, t: item.t ?? 0});
                }
                for (const [query, entry] of Object.entries(data.queries ?? {})) {
                    if (!this._queries.has(query) && typeof entry?.id === 'string')
                        this._queries.set(query, {id: entry.id, t: entry.t ?? 0});
                }
            } catch (error) {
                if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                    console.warn(`Dash Seek: could not read history: ${error.message}`);
            }
        });
    }

    /**
     * @param {string} query - normalized query that led to the pick
     * @param {string} id - result key
     */
    record(query, id) {
        if (!this.enabled || !id)
            return;

        const now = Date.now();
        const item = this._items.get(id) ?? {n: 0, t: 0};
        item.n = Math.min(item.n + 1, 10000);
        item.t = now;
        this._items.set(id, item);

        if (query) {
            this._queries.delete(query);
            this._queries.set(query, {id, t: now});
        }

        this._trim(this._queries, MAX_QUERIES);
        this._trim(this._items, MAX_ITEMS);
        this._queueSave();
    }

    _trim(map, limit) {
        if (map.size <= limit)
            return;
        const oldest = [...map.entries()].sort((a, b) => a[1].t - b[1].t);
        for (let i = 0; i < map.size - limit; i++)
            map.delete(oldest[i][0]);
    }

    /**
     * Extra score for a result, from how often and how recently it was picked.
     *
     * @param {string} query - normalized query
     * @param {string} id - result key
     * @returns {number}
     */
    boost(query, id) {
        if (!this.enabled)
            return 0;

        let boost = 0;
        const item = this._items.get(id);
        if (item) {
            const days = Math.max(0, (Date.now() - item.t) / DAY_MS);
            const recency = Math.max(0.3, Math.exp(-days / 30));
            boost += Math.min(70, 14 * Math.log2(1 + item.n)) * recency;
        }
        // The exact same query picked this result last time.
        if (query && this._queries.get(query)?.id === id)
            boost += 400;
        return boost;
    }

    /**
     * @param {string} id - result key
     * @returns {number} last time the result was picked, or 0
     */
    lastUsed(id) {
        return this._items.get(id)?.t ?? 0;
    }

    clear() {
        this._items.clear();
        this._queries.clear();
        this._dirty = true;
        this._flush();
    }

    _queueSave() {
        this._dirty = true;
        if (this._saveId)
            return;
        this._saveId = GLib.timeout_add_seconds(
            GLib.PRIORITY_LOW, SAVE_DELAY_SECONDS, () => {
                this._saveId = 0;
                this._flush();
                return GLib.SOURCE_REMOVE;
            });
    }

    _serialize() {
        return JSON.stringify({
            v: VERSION,
            items: Object.fromEntries(this._items),
            queries: Object.fromEntries(this._queries),
        });
    }

    _flush() {
        if (!this._dirty)
            return;
        this._dirty = false;

        try {
            GLib.mkdir_with_parents(this._dir, 0o700);
            const bytes = new GLib.Bytes(new TextEncoder().encode(this._serialize()));
            this._file.replace_contents_bytes_async(
                bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null,
                (file, result) => {
                    try {
                        file.replace_contents_finish(result);
                    } catch (error) {
                        console.warn(`Dash Seek: could not save history: ${error.message}`);
                    }
                });
        } catch (error) {
            console.warn(`Dash Seek: could not save history: ${error.message}`);
        }
    }

    destroy() {
        this._destroyed = true;
        if (this._saveId) {
            GLib.source_remove(this._saveId);
            this._saveId = 0;
        }
        // The async write keeps the file alive on its own until it finishes.
        this._flush();
    }
}
