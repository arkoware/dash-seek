# Dash Seek

A keyboard-first launcher for GNOME Shell 51. Press a shortcut, type, press Enter.

It finds applications, open windows, system actions (lock, log out, power off…),
results from the search providers enabled in GNOME Settings (Files, Settings,
Characters…), evaluates arithmetic, opens links, runs commands and offers a web
search as a fallback.

Unlike extensions that move the overview's search field into a popup, Dash Seek
draws its own interface and takes input with an ordinary modal grab. Nothing in
the overview is moved or patched, so the overview keeps working exactly as before
and disabling the extension leaves no trace.

## Install

```bash
make install
```

Log out and back in (a Wayland session cannot reload the shell), then:

```bash
make enable
```

The default shortcut is `Ctrl+Alt+Space`. Change it, and everything else, with
`make prefs` or from the Extensions app.

## Keys

| Key | Action |
| --- | --- |
| `Enter` | Open the selected result |
| `Ctrl+Enter` | Open a new window of the selected app |
| `↑` `↓`, `Tab`, `Ctrl+N/P/J/K` | Move the selection |
| `Page Up` / `Page Down` | Move five rows |
| `Alt+1` … `Alt+9` | Open that row directly |
| `Esc` | Close |
| `> command` | Run a command |
| `12 * (3 + 4)`, `20% of 150` | Calculate; Enter copies the result |
| `a `, `w `, `f ` then a term | Search only apps, windows or files (`w ` alone lists every window) |
| `c ` | Clipboard history; Enter copies, `Ctrl+Enter` pastes |
| `= expression` | Calculator only |

## Layout

| Path | Purpose |
| --- | --- |
| `extension.js` | Lifecycle, shortcuts, optional top bar button |
| `lib/launcher.js` | The panel: actors, keys, selection, animation |
| `lib/search.js` | Search sources and ranking |
| `lib/fuzzy.js` | Text matching (pure JS) |
| `lib/calculator.js` | Arithmetic evaluator (pure JS, no `eval`) |
| `lib/clipboard.js` | In-memory text clipboard history |
| `lib/history.js` | Remembers picks in `~/.local/state/dash-seek/history.json` |
| `prefs.js` | Preferences window |

## Development

```bash
make test    # unit tests for matching and the calculator
make pack    # build/ zip for gnome-extensions install
```

The extension is written in GJS (JavaScript), the only language GNOME Shell
loads extensions in. There is no helper process: the app index lives in memory
and a query is answered in well under a millisecond.
