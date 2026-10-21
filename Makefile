# Offline defaults; explicit operator targets for setup and installation.
SHELL := /bin/sh
.SHELLFLAGS := -eu -c
.DEFAULT_GOAL := help
.NOTPARALLEL:
NODE ?= node
NPM ?= npm
# npm never runs dependency lifecycle scripts, update checks, audits or funding calls from these targets.
export npm_config_ignore_scripts := true
export npm_config_update_notifier := false
export npm_config_audit := false
export npm_config_fund := false
PLUGIN := remote@devsolux-remote
REPOSITORY := devsolux/remote
# package.json is the version authority; read lazily with sed so help never starts Node.
VERSION ?= $(shell sed -n 's/^  "version": "\([^"]*\)",$$/\1/p' package.json)
# Locally built, reviewed release archive (make package); override with SKILLS_DB=/path/remote-plugin-<version>.zip
SKILLS_DB ?= .build/remote-plugin-$(VERSION).zip
# Isolated package for the independent official MCP SDK client; never a runtime dependency
PROBE_DIR := probe

.PHONY: help setup setup-probe lock-probe doctor refresh-releases sign-releases setup-confined check lint test test-sdk run-audit preflight build verify-build publish-check package source release clean host-validate install-claude install-codex install-claude-local install-codex-local \
	typecheck build-check validate schemas manifest pack-release check-config version deps-audit ci

help: ## Show maintenance targets; no tools installed or started
	@awk 'BEGIN {FS = ":.*## "} /^[a-zA-Z0-9_-]+:.*## / {printf "  %-23s %s\n", $$1, $$2}' $(MAKEFILE_LIST)

setup: ## Explicit network step: install the pinned dev toolchain from package-lock.json (runtime has no third-party dependencies)
	@if [ -L node_modules ] || { [ -e node_modules ] && [ ! -f node_modules/.package-lock.json ]; }; then \
		echo 'Refusing to adopt an unrecognized or symlinked node_modules' >&2; exit 1; fi
	$(NPM) ci --ignore-scripts --no-audit --no-fund

setup-probe: setup ## Explicit network opt-in: install the reviewed official MCP SDK client into probe/ (lockfile integrity hashes only)
	@if [ -L $(PROBE_DIR)/node_modules ] || { [ -e $(PROBE_DIR)/node_modules ] && [ ! -f $(PROBE_DIR)/node_modules/.package-lock.json ]; }; then \
		echo 'Refusing to adopt an unrecognized or symlinked $(PROBE_DIR)/node_modules' >&2; exit 1; fi
	$(NPM) ci --prefix $(PROBE_DIR) --ignore-scripts --no-audit --no-fund

lock-probe: ## Maintainer network step: re-resolve probe/package-lock.json with integrity hashes for every platform, then review the diff
	$(NPM) install --prefix $(PROBE_DIR) --package-lock-only --ignore-scripts --no-audit --no-fund

doctor: ## Report installed capabilities without starting hosts or the service
	./remote.sh doctor

refresh-releases: ## Offline maintainer step: inspect the release archive (SKILLS_DB) and print its candidate pin; nothing is rewritten
	@[ -f "$(SKILLS_DB)" ] || { echo "No release archive at $(SKILLS_DB); run make package (or make release) or pass SKILLS_DB=/path/remote-plugin-<version>.zip" >&2; exit 1; }
	$(NPM) run source:inspect -- --db "$(SKILLS_DB)"

sign-releases: ## Release step (owner approval): sign the .build/ packages keyless with cosign into .build/signatures.json
	@command -v cosign >/dev/null || { echo "cosign is required (https://docs.sigstore.dev/cosign/system_config/installation/)" >&2; exit 1; }
	$(NODE) scripts/sign-releases.mjs

setup-confined: build ## Explicit host-state change: install the pinned, reviewed SKILLS_DB archive into a confined REMOTE_DB_DIR and probe it
	$(NODE) scripts/install-db.mjs --db "$(SKILLS_DB)"

check: ## Validate types, bundle drift, tests, plugin structure, generated packages and tool schemas (rewrites only identical dist/)
	$(NPM) run check

lint: check ## Alias for the offline source checks

test: ## Run all tests compiled into a temporary directory; no network/native binaries
	$(NPM) test

test-sdk: build ## Explicit optional-SDK test: official MCP client against the bundled stdio server with an empty private home, not a host
	$(NODE) scripts/test-sdk.mjs

run-audit: ## Offline owner review of a saved push/pull preview and its apply records (PROPOSAL=file [RUNS=dir] [NOW=iso]); reads files only, exits 1 on high findings
	@[ -n "$(PROPOSAL)" ] || { echo "Usage: make run-audit PROPOSAL=path/to/preview.json [RUNS=apply-record-dir] [NOW=2026-10-28T12:00:00Z]  (save a preview with: node dist/remote.mjs push PROJECT > preview.json)" >&2; exit 2; }
	$(NODE) scripts/run-audit.mjs --proposal "$(PROPOSAL)" $(if $(RUNS),--runs "$(RUNS)") $(if $(NOW),--now "$(NOW)")

preflight: ## Read-only drift check before the one --apply (PROPOSAL=file [ENDPOINT=locator] [CONFIG=file]); contacts only that project's remote, writes nothing
	@[ -n "$(PROPOSAL)" ] || { echo "Usage: make preflight PROPOSAL=path/to/preview.json [ENDPOINT=sftp://host:22] [CONFIG=/absolute/config.json]" >&2; exit 2; }
	$(NODE) scripts/schedule-preflight.mjs --proposal "$(PROPOSAL)" $(if $(ENDPOINT),--endpoint "$(ENDPOINT)") $(if $(CONFIG),--config "$(CONFIG)")

build: ## Compile dist/, then regenerate host plugin manifests, tool schemas and SOURCE-MANIFEST.json from package.json and the bundle
	$(NPM) run build
	$(NPM) run packages:generate
	$(NODE) scripts/schemas.mjs --write
	$(NPM) run manifest:write

verify-build: ## Read-only drift check of generated host manifests, JSON schemas and SOURCE-MANIFEST.json
	$(NPM) run packages:check
	$(NODE) scripts/schemas.mjs --check
	$(NPM) run manifest:check

publish-check: ## Offline gate before any push: source checks, committed-plugin drift and a current SOURCE-MANIFEST.json
	$(NPM) run check >/dev/null
	$(NPM) run packages:check >/dev/null
	$(NPM) run manifest:check >/dev/null

package: check build ## Create deterministic plugin ZIP and checksum in .build/
	$(NODE) scripts/archive.mjs plugin

source: check build ## Create complete source ZIP with generated plugin and checksum in .build/
	$(NODE) scripts/archive.mjs source

release: ## Ordered core verification and packages; no publish/native acceptance claim
	$(MAKE) check
	$(MAKE) test
	$(MAKE) build
	$(MAKE) verify-build
	$(NODE) scripts/archive.mjs plugin
	$(NODE) scripts/archive.mjs source

clean: ## Remove only marked .build/ and compiler-only .test-build/ (dist/ is the tracked runtime); preserve node_modules, probe/ and REMOTE_DB_DIR
	$(NODE) scripts/archive.mjs clean

host-validate: build ## Explicit installed-Claude marketplace and plugin manifest validation (no app binaries)
	@command -v claude >/dev/null || { echo "Claude CLI is required" >&2; exit 1; }
	claude plugin validate --strict .
	claude plugin validate --strict .claude-plugin/plugin.json

install-claude: ## Explicit host-state change: install the published Git marketplace
	@command -v claude >/dev/null || { echo "Claude CLI is required" >&2; exit 1; }
	claude plugin marketplace add https://github.com/$(REPOSITORY)
	claude plugin install $(PLUGIN)

install-codex: ## Explicit host-state change: install the published Git marketplace
	@command -v codex >/dev/null || { echo "Codex CLI is required" >&2; exit 1; }
	codex plugin marketplace add $(REPOSITORY)
	codex plugin add $(PLUGIN)

install-claude-local: build ## Explicit host-state change: install the local marketplace
	@command -v claude >/dev/null || { echo "Claude CLI is required" >&2; exit 1; }
	claude plugin marketplace add "$(CURDIR)"
	claude plugin install $(PLUGIN)

install-codex-local: build ## Explicit host-state change: install the local marketplace
	@command -v codex >/dev/null || { echo "Codex CLI is required" >&2; exit 1; }
	codex plugin marketplace add "$(CURDIR)"
	codex plugin add $(PLUGIN)

# -----------------------------------------------------------------------------
# Granular steps over the existing npm scripts (each is also part of check/release)
# -----------------------------------------------------------------------------

typecheck: ## Strict TypeScript for source and tests (no emit)
	$(NPM) run typecheck

build-check: ## Read-only: the tracked dist/ bundle and licenses match a fresh in-memory build
	$(NPM) run build:check

validate: ## Read-only: marketplace entries, plugin identities and host launch configurations agree
	$(NPM) run validate:plugins
	$(NPM) run packages:check

schemas: ## Regenerate schemas/tools.json from the bundled server after reviewing a tool contract change
	$(NODE) scripts/schemas.mjs --write

manifest: ## Re-record SOURCE-MANIFEST.json after reviewing the source tree
	$(NPM) run manifest:write

pack-release: ## The CI release archive: artifacts/remote-mcp-<version>.zip and its checksum (refuses stale inputs)
	$(NPM) run pack:release

check-config: ## Print the effective operator configuration without starting MCP (reads the private profile, never secrets)
	@[ -f dist/remote.mjs ] || { echo "dist/remote.mjs is missing; run make build" >&2; exit 1; }
	$(NODE) dist/remote.mjs --check-config

version: ## Print the package version and the bundled runtime version
	@echo "package.json: $(VERSION)"
	@$(NODE) dist/remote.mjs --version

deps-audit: ## Explicit network step: npm audit of the locked dependency tree (the bundle ships every runtime dependency)
	$(NPM) audit --audit-level=moderate

ci: ## Local equivalent of the CI job: full check, then the release archive
	$(MAKE) check
	$(MAKE) pack-release

# -----------------------------------------------------------------------------
# GitHub — CLI auth, local repo init, gh repo create, push (override as needed)
# -----------------------------------------------------------------------------

GITHUB_ORG  ?= devsolux
GITHUB_REPO ?= remote
GITHUB_FULL ?= $(GITHUB_ORG)/$(GITHUB_REPO)
# Fallback if you add origin by hand instead of gh repo create:
GIT_REMOTE_SSH ?= git@github.com:$(GITHUB_FULL).git

.PHONY: git-check github-check github-auth git-init git-main github-initial-commit \
	github-repo-create github-remote-ssh github-verify github-pull github-push github-bootstrap \
	github-allow-action github-run-workflow

git-check: ## Require git
	@command -v git >/dev/null 2>&1 || { echo "error: git is required"; exit 1; }

github-check: git-check ## Require git and the GitHub CLI
	@command -v gh >/dev/null 2>&1 || { echo "error: GitHub CLI (gh) is required — https://cli.github.com"; exit 1; }

# Interactive: authenticate gh with GitHub (run once per machine)
github-auth: github-check ## Interactive: authenticate gh once per machine
	gh auth login

git-init: ## Initialize the repository on main if .git is missing
	@if test -d .git; then \
		echo "Git repository already initialized (.git exists)."; \
	else \
		git init -b main; \
		echo "Initialized empty Git repository (branch: main)."; \
	fi

# Ensure current branch is named main (no-op if already main)
git-main: ## Ensure the current branch is named main
	@git rev-parse --git-dir >/dev/null 2>&1 || { echo "error: not a git repository (run: make git-init)"; exit 1; }
	@BRANCH=$$(git symbolic-ref --short HEAD 2>/dev/null || true); \
	if [ -z "$$BRANCH" ]; then \
		git symbolic-ref HEAD refs/heads/main && echo "Default branch set to main (no commits yet)."; \
	elif [ "$$BRANCH" != "main" ]; then \
		git branch -M main && echo "Renamed branch to main."; \
	else \
		echo "Already on branch main."; \
	fi

# First commit only when there is no history yet
github-initial-commit: ## First commit only when there is no history yet
	@git rev-parse --git-dir >/dev/null 2>&1 || { echo "error: not a git repository (run: make git-init)"; exit 1; }
	@if git rev-parse HEAD >/dev/null 2>&1; then \
		echo "Repository already has commits; skipping initial commit."; \
	else \
		git add -A && \
		if git diff --cached --quiet; then \
			echo "Nothing staged to commit; add files or adjust .gitignore, then commit manually."; \
			exit 1; \
		fi && \
		git commit -m "Initial commit" && \
		echo "Created initial commit."; \
	fi

# Create private repo on GitHub and set origin (skips if origin already exists)
github-repo-create: github-check ## Create the private GitHub repository and origin unless origin exists
	@if git remote get-url origin >/dev/null 2>&1; then \
		echo "Remote origin already exists:"; \
		git remote -v; \
		echo "Skipping gh repo create. Run: make github-push"; \
	else \
		gh repo create $(GITHUB_FULL) --private --source=. --remote=origin --push; \
	fi

# Optional: add SSH remote by hand (only if origin is missing)
github-remote-ssh: github-check ## Add the SSH origin by hand (only if origin is missing)
	@if git remote get-url origin >/dev/null 2>&1; then \
		echo "Remote origin already set:"; git remote -v; exit 1; \
	fi
	git remote add origin "$(GIT_REMOTE_SSH)"
	@echo "Added origin $(GIT_REMOTE_SSH) — run: git push -u origin main"

github-verify: ## Show remotes and branches
	@echo "=== git remote -v ==="
	@git remote -v
	@echo ""
	@echo "=== git branch ==="
	@git branch -a

# Fetch origin/main and update the local main branch only when GitHub has a newer commit.
# - Same commit: no-op.
# - Local commits ahead of origin/main: no-op; use github-push when ready.
# - Remote commits ahead of local main: fast-forward only.
# - Diverged history or a dirty worktree during an update: stop without changing files.
github-pull: git-check ## Fast-forward main from origin/main only; stop on divergence or a dirty worktree
	@git rev-parse --git-dir >/dev/null 2>&1 || { echo "error: not a git repository"; exit 1; }
	@git remote get-url origin >/dev/null 2>&1 || { echo "error: no origin remote (run: make github-repo-create or github-remote-ssh)"; exit 1; }
	@BRANCH=$$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true); \
	if [ "$$BRANCH" != "main" ]; then \
		echo "error: github-pull expects branch main (current: $${BRANCH:-detached})"; \
		exit 1; \
	fi
	@# Guard against a stale lock left by an interrupted git operation.
	@if test -f .git/index.lock; then \
		echo "warning: found .git/index.lock; removing stale lock"; \
		rm -f .git/index.lock; \
	fi
	@git fetch origin main
	@REMOTE=$$(git rev-parse --verify refs/remotes/origin/main 2>/dev/null || true); \
	LOCAL=$$(git rev-parse --verify HEAD 2>/dev/null || true); \
	if [ -z "$$REMOTE" ]; then \
		echo "No commit found on origin/main; nothing to pull."; \
	elif [ -z "$$LOCAL" ]; then \
		if [ -n "$$(git status --porcelain)" ]; then \
			echo "error: local repository has no commit and the worktree is not clean; refusing to overwrite files"; \
			exit 1; \
		fi; \
		git checkout -B main origin/main && \
		echo "Updated main to remote commit $$REMOTE."; \
	elif [ "$$LOCAL" = "$$REMOTE" ]; then \
		echo "Already up to date ($$LOCAL); no committed change on GitHub."; \
	elif git merge-base --is-ancestor "$$REMOTE" "$$LOCAL"; then \
		echo "Local main contains origin/main and has committed changes; nothing to pull."; \
	elif git merge-base --is-ancestor "$$LOCAL" "$$REMOTE"; then \
		if [ -n "$$(git status --porcelain)" ]; then \
			echo "error: origin/main has a newer commit, but the worktree is not clean; commit or stash local changes first"; \
			exit 1; \
		fi; \
		git merge --ff-only origin/main && \
		echo "Updated main: $$LOCAL -> $$REMOTE"; \
	else \
		echo "error: local main and origin/main have diverged; resolve with an explicit merge or rebase"; \
		exit 1; \
	fi

# Stages all changes, commits with message = short local datetime (YYYYMMDD-HHMMSS) if needed, then pushes.
# Custom message: make github-push GITHUB_COMMIT_MSG='wip'
GITHUB_COMMIT_MSG ?=

github-push: github-check ## Stage everything, commit if needed (GITHUB_COMMIT_MSG or a timestamp) and push main
	@git rev-parse --git-dir >/dev/null 2>&1 || { echo "error: not a git repository"; exit 1; }
	@git remote get-url origin >/dev/null 2>&1 || { echo "error: no origin remote (run: make github-repo-create or github-remote-ssh)"; exit 1; }
	@# Guard against a stale lock left by an interrupted git operation.
	@if test -f .git/index.lock; then \
		echo "warning: found .git/index.lock; removing stale lock"; \
		rm -f .git/index.lock; \
	fi
	@STAMP=$$(date +%Y%m%d-%H%M%S); \
	git add -A; \
	if git diff --cached --quiet; then \
		echo "No changes to commit; pushing."; \
	else \
		if [ -n "$(GITHUB_COMMIT_MSG)" ]; then \
			git commit -m "$(GITHUB_COMMIT_MSG)" && echo "Committed (custom message)."; \
		else \
			git commit -m "$$STAMP" && echo "Committed: $$STAMP"; \
		fi; \
	fi
	git push -u origin main

# Full flow (sequential — safe with make -j): init → main → commit → gh create → verify
github-bootstrap: ## Full flow: init, main, first commit, private repo, verify
	@$(MAKE) github-check
	@$(MAKE) git-init
	@$(MAKE) git-main
	@$(MAKE) github-initial-commit
	@$(MAKE) github-repo-create
	@$(MAKE) github-verify

github-allow-action: github-check ## Repo setting: read-only github.token that may open and approve pull requests (ci.yml itself needs neither)
	gh api -X PUT repos/$(GITHUB_FULL)/actions/permissions/workflow -f default_workflow_permissions=read -F can_approve_pull_request_reviews=true

github-run-workflow: github-check ## Trigger the remote checks workflow (ci.yml: Ubuntu, macOS and Windows; Node 22, 24 and 22.12.0) now
	gh workflow run ci.yml --repo $(GITHUB_FULL)
