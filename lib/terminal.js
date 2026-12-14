// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

// Opens a terminal window that runs a program. Every terminal has its own
// way of being told what to run, so each known one is listed with the
// arguments that come before the program.
const KNOWN_TERMINALS = [
    ['ptyxis', ['ptyxis', '--']],
    ['kgx', ['kgx', '-e']],
    ['gnome-terminal', ['gnome-terminal', '--']],
    ['ghostty', ['ghostty', '-e']],
    ['kitty', ['kitty']],
    ['alacritty', ['alacritty', '-e']],
    ['foot', ['foot']],
    ['wezterm', ['wezterm', 'start', '--']],
    ['konsole', ['konsole', '-e']],
    ['xterm', ['xterm', '-e']],
];

function terminalPrefix(settings) {
    const custom = settings.get_string('terminal-command').trim();
    if (custom) {
        const [, argv] = GLib.shell_parse_argv(custom);
        return argv;
    }

    for (const [program, prefix] of KNOWN_TERMINALS) {
        if (GLib.find_program_in_path(program))
            return prefix;
    }
    throw new Error('No terminal found. Set one in the Dash Seek preferences.');
}

/**
 * @param {Gio.Settings} settings
 * @param {string[]} argv - the program to run and its arguments
 */
export function runInTerminal(settings, argv) {
    Gio.Subprocess.new([...terminalPrefix(settings), ...argv], Gio.SubprocessFlags.NONE);
}

/**
 * Opens a terminal with a shell in a folder.
 *
 * @param {Gio.Settings} settings
 * @param {string} directory
 */
export function openTerminalIn(settings, directory) {
    // Going through "cd" works the same in every terminal, including the
    // ones that hand the request to an already running instance.
    runInTerminal(settings, [
        'sh', '-c', 'cd -- "$1" && exec "${SHELL:-/bin/sh}"', 'sh', directory,
    ]);
}
