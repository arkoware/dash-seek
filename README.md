# Dash Seek

A fast, keyboard-first launcher for GNOME Shell. Press a shortcut, type, press Enter.

![Dash Seek showing results for "fi"](docs/screenshot.png)

## What it finds

- **Applications**, ranked by how well they match, how often you use them, and
  what you picked last time for the same query
- **Open windows**, by title or app name
- **System actions**: lock, log out, suspend, power off, screenshot
- **GNOME search providers**: Files, Settings, Characters and whatever else is
  switched on in Settings → Search, each of which can be turned off for Dash Seek alone
- **Calculator**: `12 * (3 + 4)`, `20% of 150`, `sqrt(2)`; Enter copies the result
- **Clipboard history**: text you copied this session
- **Projects**: git repositories under your project folders; Enter opens the
  editor, `Ctrl+Enter` a terminal in the folder
- **SSH hosts** from `~/.ssh/config`; Enter opens a terminal running `ssh`
- **End a process**: find one of your own processes by name and end it
- **Links and commands**: type an address to open it, or `> command` to run one
- **Web search** as the last row

## Why another launcher

Extensions of this kind usually move the overview's own search field and result
list into a popup. That works until a GNOME release changes those internals, and
then the overview breaks along with the extension.

Dash Seek draws its own interface and takes input with an ordinary modal grab,
the same mechanism the Alt+F2 dialog uses. Nothing in the overview is moved or
patched, so the overview keeps working exactly as before, and disabling the
extension leaves no trace.

## Requirements

- GNOME Shell 51

It has been tested on Fedora 45 (GNOME Shell 51.2, Wayland) only. It uses APIs
introduced in GNOME 51, so it will not load on older releases.

## Install

```bash
git clone https://github.com/arkoware/dash-seek.git
```

```bash
cd dash-seek && make install
```

Log out and back in (a Wayland session cannot reload the shell), then:

```bash
gnome-extensions enable dash-seek@arkoware.github.io
```

The default shortcut is `Ctrl+Alt+Space`. Change it, and everything else, in the
Extensions app or with:

```bash
gnome-extensions prefs dash-seek@arkoware.github.io
```

To remove it:

```bash
gnome-extensions uninstall dash-seek@arkoware.github.io
```

## Keys

| Key | Action |
| --- | --- |
| `Enter` | Open the selected result |
| `Ctrl+Enter` | Open a new window of the selected app |
| `↑` `↓`, `Tab`, `Ctrl+N/P/J/K` | Move the selection |
| `Page Up` / `Page Down` | Move five rows |
| `Alt+1` … `Alt+9` | Open that row directly |
| `Esc` | Close |

## Prefixes

Start the query with one of these to search a single source.

| Prefix | Searches |
| --- | --- |
| `a ` | Applications |
| `w ` | Open windows (`w ` alone lists them all, most recent first) |
| `f ` | Files |
| `c ` | Clipboard history; Enter copies, `Ctrl+Enter` pastes |
| `p ` | Projects (`p ` alone lists them, most recently opened first); Enter opens the editor, `Ctrl+Enter` a terminal |
| `s ` | SSH hosts; Enter connects in a terminal |
| `k ` | Your processes, largest first; Enter ends one, `Ctrl+Enter` force-kills, both after a second Enter to confirm |
| `=` | Calculator, for example `=5*5` |
| `>` | Runs the rest as a command |

![Clipboard history](docs/screenshot-clipboard.png)

## Preferences

- **General**: two shortcuts, which monitor to appear on, suggestions before
  typing, an optional top bar button
- **Appearance**: dark, light or custom colour, background and whole-launcher opacity, border, corner radius,
  width, position, row density, text size, blur or dim behind the panel, animation
- **Search**: every source on or off, a switch per search provider, result
  counts, the web search address, and buttons to clear the pick history and the
  clipboard history
- **Tools**: projects (folders to search, depth, which editor opens them,
  whether they appear in normal results), ending processes (on or off, ask
  first), SSH hosts (on or off) and the terminal command used by both

## Privacy

- **Clipboard history** is kept in memory only. It is never written to disk and
  is empty after you log out. Entries a password manager marks as secret are
  skipped; a password copied by hand from a plain text file is not marked and is
  recorded like any other text. The feature can be switched off.
- **SSH hosts**: only the host names are read from `~/.ssh/config` and the
  files it includes. Addresses, users and keys are not read.
- **Processes** are listed only behind the `k ` prefix, only your own, and never
  the ones the session depends on (GNOME Shell, systemd, the session manager).
- **Pick history** (which results you opened, used for ranking) is stored in
  `~/.local/state/dash-seek/history.json`. It can be switched off and cleared.
- **Web search** opens your browser with the query in the address. Nothing is
  sent anywhere until you choose that row. The default address is DuckDuckGo and
  can be changed.

The extension makes no network requests of its own.

## Development

```bash
make test    # unit tests for matching and the calculator
```

```bash
make pack    # builds a zip in build/ for gnome-extensions install
```

The extension is written in GJS (JavaScript), the language GNOME Shell loads
extensions in. There is no helper process: the app index lives in memory.

| Path | Purpose |
| --- | --- |
| `extension.js` | Lifecycle, shortcuts, optional top bar button |
| `lib/launcher.js` | The panel: actors, keys, selection, animation |
| `lib/search.js` | Search sources, prefixes and ranking |
| `lib/fuzzy.js` | Text matching (pure JS) |
| `lib/calculator.js` | Arithmetic evaluator (pure JS, no `eval`) |
| `lib/clipboard.js` | In-memory text clipboard history |
| `lib/projects.js` | Project folders: background scan, open in editor or terminal |
| `lib/processes.js` | Listing and ending your own processes |
| `lib/ssh.js` | SSH host names from `~/.ssh/config` |
| `lib/terminal.js` | Opening a terminal that runs a program |
| `lib/parsers.js` | Text parsing for the three above (pure JS) |
| `lib/history.js` | Pick history |
| `prefs.js` | Preferences window |

Bug reports and pull requests are welcome. Please say which GNOME Shell version
you are on.

## Licence

Copyright © 2026 arkoware

Dash Seek is free software, released under the
[GNU General Public License, version 3 or later](LICENSE). It comes with no
warranty.
