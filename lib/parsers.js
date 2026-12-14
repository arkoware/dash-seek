// SPDX-License-Identifier: GPL-3.0-or-later

// Text parsing shared by the project, process and SSH sources. Nothing here
// touches the shell or the file system, so all of it is covered by
// tests/unit.js.

/**
 * @param {string} path - may start with "~"
 * @param {string} home
 * @returns {string} absolute path without a trailing slash, or '' if not absolute
 */
export function expandHome(path, home) {
    let result = (path ?? '').trim();
    if (result === '~')
        result = home;
    else if (result.startsWith('~/'))
        result = `${home}/${result.slice(2)}`;

    if (!result.startsWith('/'))
        return '';
    return result.length > 1 ? result.replace(/\/+$/, '') : result;
}

/**
 * @param {string} path
 * @param {string} home
 * @returns {string} the path with the home folder written as "~"
 */
export function displayPath(path, home) {
    if (path === home)
        return '~';
    return home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

function splitWords(text) {
    const words = [];
    const pattern = /"([^"]*)"|(\S+)/g;
    let match;
    while ((match = pattern.exec(text)) !== null)
        words.push(match[1] ?? match[2]);
    return words;
}

/**
 * Whether a host alias is safe to hand to ssh as its only argument.
 *
 * @param {string} name
 * @returns {boolean}
 */
export function validHost(name) {
    return /^[A-Za-z0-9_][A-Za-z0-9_.@%:+-]*$/.test(name ?? '');
}

/**
 * Reads the host aliases and Include lines out of an ssh_config file. Only
 * the names are read; addresses, users and keys are ignored.
 *
 * @param {string} text
 * @returns {{hosts: string[], includes: string[]}}
 */
export function parseSshConfig(text) {
    const hosts = [];
    const includes = [];

    for (const rawLine of (text ?? '').split('\n')) {
        const line = rawLine.trim();
        if (!line || line.startsWith('#'))
            continue;

        const match = /^(\S+?)(?:\s*=\s*|\s+)(.*)$/.exec(line);
        if (!match)
            continue;

        const keyword = match[1].toLowerCase();
        const words = splitWords(match[2]);
        if (keyword === 'host') {
            for (const word of words) {
                // Patterns ("*", "?") and negations describe groups of hosts.
                if (/[*?!]/.test(word) || !validHost(word))
                    continue;
                if (!hosts.includes(word))
                    hosts.push(word);
            }
        } else if (keyword === 'include') {
            includes.push(...words);
        }
    }
    return {hosts, includes};
}

/**
 * @param {string} text - contents of /proc/PID/status
 * @returns {{name: string, uid: number, rssKb: number} | null}
 */
export function parseProcStatus(text) {
    const name = /^Name:\s*(.*)$/m.exec(text ?? '')?.[1]?.trim();
    const uid = /^Uid:\s*(\d+)/m.exec(text ?? '')?.[1];
    if (!name || uid === undefined)
        return null;

    // Kernel threads and zombies have no VmRSS line.
    const rss = /^VmRSS:\s*(\d+)\s*kB/m.exec(text)?.[1];
    return {name, uid: Number(uid), rssKb: rss ? Number(rss) : 0};
}

/**
 * @param {string} text - contents of /proc/PID/cmdline
 * @returns {string[]}
 */
export function parseCmdline(text) {
    return (text ?? '').split('\0').filter(Boolean);
}

/**
 * The name to show for a process: the program it runs when that is known,
 * since the kernel's own name is cut at 15 characters.
 *
 * @param {string} comm
 * @param {string[]} argv
 * @returns {string}
 */
export function processName(comm, argv) {
    const program = (argv[0] ?? '').split(' ')[0].split('/').pop();
    return program && program.startsWith(comm.slice(0, 15)) ? program : comm;
}

/**
 * @param {number} kb
 * @returns {string}
 */
export function formatMemory(kb) {
    if (kb >= 1024 * 1024)
        return `${(kb / 1024 / 1024).toFixed(1)} GB`;
    if (kb >= 1024)
        return `${Math.round(kb / 1024)} MB`;
    return `${kb} kB`;
}

/**
 * Builds the argument list for a command template such as "code %s".
 *
 * @param {string[]} template - the command, already split into arguments
 * @param {string} value - replaces "%s"; appended when there is no "%s"
 * @returns {string[]}
 */
export function fillTemplate(template, value) {
    if (template.length === 0)
        return [];
    if (!template.some(part => part.includes('%s')))
        return [...template, value];
    return template.map(part => part.replaceAll('%s', value));
}
