UUID := dash-seek@arkoware.github.io
DEST := $(HOME)/.local/share/gnome-shell/extensions/$(UUID)
SOURCES := metadata.json extension.js prefs.js stylesheet.css
BUILD := build

.PHONY: all schemas test install uninstall enable disable prefs pack clean

all: schemas

schemas:
	glib-compile-schemas --strict schemas/

test:
	gjs -m tests/unit.js

install: schemas
	rm -rf "$(DEST)"
	mkdir -p "$(DEST)/lib" "$(DEST)/schemas"
	cp $(SOURCES) "$(DEST)/"
	cp lib/*.js "$(DEST)/lib/"
	cp LICENSE "$(DEST)/"
	cp schemas/*.xml schemas/gschemas.compiled "$(DEST)/schemas/"
	@echo "Installed to $(DEST)"
	@echo "Log out and back in (Wayland cannot reload the shell), then run: make enable"

uninstall:
	rm -rf "$(DEST)"

enable:
	gnome-extensions enable $(UUID)

disable:
	gnome-extensions disable $(UUID)

prefs:
	gnome-extensions prefs $(UUID)

pack: schemas
	mkdir -p $(BUILD)
	gnome-extensions pack --force --out-dir=$(BUILD) --extra-source=lib --extra-source=LICENSE .

clean:
	rm -rf $(BUILD) schemas/gschemas.compiled
