# AGENTS.md

Guidance for AI coding agents (Codex, Claude Code and others) working in this
repository. `CLAUDE.md` imports this file; keep project rules here only.

## Project

Remote MCP: a local stdio MCP server and operator CLI (TypeScript, Node.js 24+,
ESM) that synchronizes named local projects with FTP/FTPS, SFTP, S3-compatible
storage and GitHub, preview-first. One esbuild bundle, `plugin/dist/remote.mjs`, serves
every host. Read [docs/architecture.md](docs/architecture.md) for module
responsibilities and [SECURITY.md](SECURITY.md) for the security boundary before
changing behavior.

## Git workflow

- Work directly on `main`. Do not create feature branches, worktrees or pull
  requests unless the maintainer asks for one.
- Before starting, make sure `main` is current: `make github-pull` fast-forwards
  from `origin/main` and stops on divergence or a dirty tree.
- Make logical commits: one coherent change per commit, with a message that says
  what changed and why. Never commit secrets, `node_modules/`, `.build/` or
  `.test-build/`.
- Never force-push, rewrite published history, or delete branches or tags.
- Commit, push, tag and publish releases only when the maintainer asks.
  Run `make publish-check` before any push.
- CI (`.github/workflows/ci.yml`) runs only when started by hand; pushes and pull
  requests start nothing. Start a run (`gh workflow run ci.yml -f platform=...`)
  only when the maintainer asks, on the fewest runners that answer the question.

## Commands

| Task | Command |
| --- | --- |
| Install the pinned toolchain (network) | `make setup` |
| Full gate: types, all tests, bundle reproducibility, manifests, schemas | `make check` |
| Rebuild the bundle and regenerate host manifests, tool schemas and `SOURCE-MANIFEST.json` | `make build` |
| Gate before a push (check plus generated-file and manifest drift) | `make publish-check` |
| Client plugin ZIP and SHA-256 in `.build/` | `make dist` |
| One test file | `npm run build && npx tsc -p tsconfig.test.json && node --test .test-build/test/NAME.test.js` |
| Dependency audit (network) | `make deps-audit` |

## Generated files

`package.json` is the only version authority. To release a new version, change
it and `CHANGELOG.md`, then run `make build`. Never hand-edit files that
`make build` writes: everything in `plugin/` (the bundle, its license inventory,
the host manifests and the copies of `LICENSE` and `NOTICE`), the marketplaces
`.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json`, the
lockfile root version, `schemas/tools.json` and `SOURCE-MANIFEST.json`. Run
`make build` after any source, test, doc or script change so the manifest stays
current.

`plugin/` is the installable plugin and is committed, so hosts can install straight
from `https://github.com/devsolux/remote`. Commit the rebuilt `plugin/` in the same
commit as the source change that produced it; `make publish-check` and the CI
workflow fail when the committed files differ from a fresh build. Never add a `package.json`, lockfile or other file to
`plugin/`: hosts copy that directory into every installation, and Claude Code
installs npm packages for a plugin root with a `package.json` and a lockfile.
`scripts/validate-packaging.mjs` enforces the allowlist.

## Rules that must hold

- No plaintext secrets anywhere: credentials live only in the OS-protected vault.
  Credential management, `doctor` and the internal GitHub CLI runner are operator
  CLI features and must never become MCP tools.
- Server stdout is reserved for the MCP protocol.
- Never weaken TLS verification, SSH host-key pinning, the preview-first sync
  flow, single-use plans, conflict blocking or the no-deletion guarantee.
- Run helper programs without a shell, with fixed arguments, a constructed
  environment, bounded output and deadlines (see `src/subprocess.ts`).
- SFTP goes through node-ssh (`src/remote/sftp.ts`); do not import `ssh2`
  directly in `src/`. GitHub requests go through the transport boundary in
  `src/remote/github-api.ts`, so GitHub CLI and the HTTP API stay identical.
- Tests must not touch the developer's real OS credential store, SSH agent keys or
  live provider accounts. Use the test key protectors in `test/helpers/`, the
  loopback FTP/SFTP fixtures and the fake GitHub models.
- Every security-relevant fix needs a regression test. Do not weaken or delete a
  valid test to make the suite pass.
- Dependencies are exact-pinned (`.npmrc` sets `save-exact`) and bundled; every
  bundled package needs license text, which `scripts/build.mjs` enforces.
- Record only verification that actually ran in `docs/verification.md`.
