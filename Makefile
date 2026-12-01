# Run Rescript from source. `make` (or `make help`) lists the targets.
#
# Everything runs on the host, not in Docker: the desktop app is an Electron
# GUI, and the web app needs the host browser's WebGPU anyway.

SHELL := /bin/bash
.DEFAULT_GOAL := help

# A Homebrew libvips makes sharp (pulled in by Next.js and transformers.js) try
# to build itself from source, which fails. Use its bundled libvips instead.
export SHARP_IGNORE_GLOBAL_LIBVIPS := 1

NODE_WANTED := $(shell cat .nvmrc)
NODE_HAVE := $(shell node -p 'process.versions.node.split(".")[0]' 2>/dev/null)

OS := $(shell uname -s)
ARCH := $(shell uname -m)

# Local desktop builds are for this machine only: one arch, no installer, no
# publishing. Macs get an ad-hoc signature instead of a Developer ID, which is
# enough to run an app you built yourself (it never gets quarantined).
ifeq ($(OS),Darwin)
  APP_BUILD_FLAGS := --mac dir --arm64 -c.mac.identity=- -c.mac.notarize=false
  APP_PATH := dist/mac-arm64/Rescript.app
else ifeq ($(OS),Linux)
  APP_BUILD_FLAGS := --linux AppImage
  APP_PATH := dist/Rescript-linux.AppImage
endif

.PHONY: help node-check setup update dev desktop app install latest check clean

help: ## List the targets
	@grep -E '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | \
		awk 'BEGIN {FS = ":.*## "}; {printf "  \033[36mmake %-8s\033[0m %s\n", $$1, $$2}'

node-check:
	@if [ -z "$(NODE_HAVE)" ]; then \
		echo "Node.js isn't installed. Install Node $(NODE_WANTED) (e.g. 'nvm install')."; exit 1; \
	elif [ "$(NODE_HAVE)" != "$(NODE_WANTED)" ]; then \
		echo "warning: Node $(NODE_HAVE) is active; CI and releases use Node $(NODE_WANTED) ('nvm use')."; \
	fi

setup: node-check ## Install dependencies (clean, from the lockfile)
	npm ci

update: ## Pull the current branch and reinstall dependencies
	git pull --ff-only
	$(MAKE) setup

dev: ## Run the web app with hot reload at http://localhost:3000
	npm run dev

desktop: ## Run the desktop app with hot reload
	npm run electron:dev

app: node-check ## Build the desktop app for this machine into dist/
ifndef APP_PATH
	$(error Desktop builds are only supported on macOS (Apple Silicon) and Linux)
endif
ifeq ($(OS)-$(ARCH),Darwin-x86_64)
	$(error Intel Macs aren't supported for now)
endif
	npm run export:desktop
	npm run build:electron
	npm run fetch:ffmpeg -- --host
	npx electron-builder $(APP_BUILD_FLAGS) --publish never --config.npmRebuild=false
	@echo "Built $(APP_PATH)"

install: ## Install the built app (macOS: into /Applications)
ifeq ($(OS),Darwin)
	@test -d "$(APP_PATH)" || { echo "Nothing to install; run 'make app' first."; exit 1; }
	rm -rf /Applications/Rescript.app
	cp -R "$(APP_PATH)" /Applications/
	@echo "Installed /Applications/Rescript.app"
else
	@test -f "$(APP_PATH)" || { echo "Nothing to install; run 'make app' first."; exit 1; }
	chmod +x "$(APP_PATH)"
	@echo "Run $(APP_PATH) directly, or move it somewhere on your PATH."
endif

latest: update app install ## Pull, rebuild and install the latest desktop app

check: ## Lint, typecheck and run the tests
	npm run lint
	npx next typegen
	npx tsc --noEmit
	npm run typecheck:electron
	npm run test:i18n
	npm run test:projects
	npm run test:timeline
	npm run test:ffmpeg

clean: ## Remove build output (keeps node_modules)
	rm -rf .next out electron-dist dist
