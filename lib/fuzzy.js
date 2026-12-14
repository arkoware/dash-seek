// SPDX-License-Identifier: GPL-3.0-or-later

// Text matching and scoring. Pure JavaScript: no GNOME imports, so it can be
// unit-tested with plain gjs.

const BOUNDARY = /[\s\-_./:()[\]+,]/;
const WORD_START_SCORE = 700;

/**
 * Lower-cases and strips diacritics, so "Čaj" matches "caj".
 *
 * @param {string} text
 * @returns {string}
 */
export function normalize(text) {
    if (!text)
        return '';
    return text
        .normalize('NFD')
        .replace(/\p{M}+/gu, '')
        .toLowerCase()
        .replace(/đ/g, 'd')
        .replace(/ß/g, 'ss');
}

function isBoundary(text, index) {
    return index === 0 || BOUNDARY.test(text[index - 1]);
}

function acronym(text) {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        if (!BOUNDARY.test(text[i]) && isBoundary(text, i))
            out += text[i];
    }
    return out;
}

// Characters of `query` in order, not necessarily adjacent. Only accepted when
// the first character starts a word, which keeps random scattered hits out.
function subsequenceScore(query, text) {
    if (query.length < 2 || query.length > text.length)
        return 0;

    let ti = 0;
    let score = 300;
    let previous = -2;
    let first = -1;

    for (let qi = 0; qi < query.length; qi++) {
        const ch = query[qi];
        let found = -1;
        for (let i = ti; i < text.length; i++) {
            if (text[i] !== ch)
                continue;
            if (qi === 0 && !isBoundary(text, i))
                continue;
            found = i;
            break;
        }
        if (found < 0)
            return 0;

        if (first < 0)
            first = found;
        if (found === previous + 1)
            score += 14;
        else if (isBoundary(text, found))
            score += 18;
        else
            score -= Math.min(found - previous - 1, 6) * 3;

        previous = found;
        ti = found + 1;
    }

    const span = previous - first + 1;
    if (span > query.length * 4)
        return 0;

    return Math.max(120, Math.min(score, 590));
}

/**
 * How well `query` matches `text`. Both must already be normalized.
 * 0 means no match; 1000 is an exact match.
 *
 * @param {string} query
 * @param {string} text
 * @param {boolean} [fuzzy] - allow acronym and subsequence matches
 * @returns {number}
 */
export function matchScore(query, text, fuzzy = true) {
    if (!query || !text)
        return 0;
    if (text === query)
        return 1000;
    if (text.startsWith(query))
        return 900 - Math.min(text.length - query.length, 60);

    let best = 0;
    let index = text.indexOf(query, 1);
    while (index > 0) {
        if (isBoundary(text, index)) {
            best = Math.max(best, 800 - Math.min(index, 60));
            break;
        }
        // Two letters buried inside a word ("fi" in "office") are noise.
        if (query.length >= 3)
            best = Math.max(best, 600 - Math.min(index, 60));
        index = text.indexOf(query, index + 1);
    }
    if (best > 0 || !fuzzy)
        return best;

    const initials = acronym(text);
    if (initials.length > 1 && initials.startsWith(query))
        return 720 - Math.min(initials.length - query.length, 20);

    return subsequenceScore(query, text);
}

/**
 * Scores a multi-word query against several weighted fields.
 * Every word has to match at least one field.
 *
 * @param {string} query - normalized, trimmed query
 * @param {{text: string, weight: number, fuzzy: boolean, wordsOnly?: boolean}[]} fields
 * @returns {number}
 */
export function scoreFields(query, fields) {
    if (!query)
        return 0;

    const whole = bestField(query, fields);
    if (!query.includes(' '))
        return whole;

    const terms = query.split(/\s+/).filter(Boolean);
    let sum = 0;
    for (const term of terms) {
        const score = bestField(term, fields);
        if (score === 0)
            return whole;
        sum += score;
    }
    // A set of matching words ranks a little below one contiguous match.
    return Math.max(whole, (sum / terms.length) * 0.95);
}

function bestField(term, fields) {
    let best = 0;
    for (const field of fields) {
        let score = matchScore(term, field.text, field.fuzzy);
        // Descriptive fields only count when a word starts with the term.
        if (field.wordsOnly && score < WORD_START_SCORE)
            continue;
        score *= field.weight;
        if (score > best)
            best = score;
    }
    return best;
}
