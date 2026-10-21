# Release procedure

The project is prepared for `github.com/devsolux/remote`, marketplace
`devsolux-remote`, plugin `remote`, version `1.0.0`. Preparing/testing this archive
does not publish GitHub or npm content, create a tag, or install a plugin into
any account.

## Repository layout

Put the contents of the archive's `remote/` directory at the repository root,
including `.claude-plugin/`, `.agents/`, `.mcp.json`, and `.github/`. Do not add
another `remote/` nesting level. Preserve unrelated existing repository work.
Keep the original uploaded snapshot outside the release tree.

Track source, tests, lockfile, manifests, documentation, and both generated files:
`dist/remote.mjs` and `dist/THIRD_PARTY_LICENSES.txt`. Git marketplace installers
read the branch contents; attaching a ZIP to a release does not place the runtime
in that branch.

## Version authority and checks

`package.json` is canonical. For later versions, update it, the lockfile,
portable `plugin.json`, `.claude-plugin/plugin.json`, and the Claude marketplace
entry. Update the changelog and rebuild. Validation rejects version/identity drift.

```bash
npm ci --ignore-scripts
npm run check
npm run pack:release
```

The check includes strict types, real local file/process/MCP integration,
profile/credential policy, sync state/conflict/partial-progress tests, deterministic
provider transports, real loopback FTP/FTPS and SFTP sessions, S3 SDK endpoint
isolation, standalone relocated-bundle launches, manifest validation, and a
byte-for-byte rebuilt-bundle comparison. Consult the actual recorded
[verification](verification.md), not the presence of scripts, for release evidence.

The packer checks the current bundle/manifests, uses fixed ordering/timestamps and
an allowlist, and writes the ZIP plus SHA-256 checksum under `artifacts/`. It excludes
private profiles, credentials, baselines, dependencies, logs, and caches. Run the
complete suite before packaging; the packer does not replace it.

## Maintenance targets

The Makefile wraps the same scripts; `make help` lists every target. Network steps
(`setup`, `setup-probe`, `lock-probe`, `deps-audit`) and host-state changes
(`install-*`, `setup-confined`) run only when named explicitly.

| Target | Effect |
| --- | --- |
| `make check` | `npm run check`: types, tracked-bundle drift (before tests rebuild it), tests, plugin manifests, generated packages, and the MCP tool schemas in `schemas/tools.json` |
| `make build` | Rebuilds `dist/`, regenerates host manifests from `package.json` (`scripts/packages.mjs`), `schemas/tools.json`, and `SOURCE-MANIFEST.json` |
| `make verify-build` | Read-only drift check of those generated files |
| `make package` / `make source` | Deterministic plugin and complete source ZIPs with SHA-256 sidecars in `.build/` |
| `make release` | Check, test, build, verify, then both `.build/` archives |
| `make refresh-releases` | Inspects a release ZIP (`SKILLS_DB`, default `.build/remote-plugin-<version>.zip`) and prints its candidate pin |
| `make setup-confined REMOTE_DB_DIR=/abs/dir` | Installs that pinned ZIP into a private directory and probes the installed runtime |
| `make sign-releases` | Keyless cosign signatures for `.build/` archives (owner approval) |
| `make test-sdk` | Official MCP SDK client from `probe/` against the bundled server with an empty private home |
| `make run-audit PROPOSAL=preview.json [RUNS=dir]` | Offline review of a saved `push`/`pull` preview and later apply records; exits 1 on high findings |
| `make preflight PROPOSAL=preview.json [ENDPOINT=sftp://host:22]` | Fresh read-only preview of the same project, compared with the reviewed one before `--apply` |
| `make doctor` | Report-only toolchain, build, profile-location, and CLI availability check |
| `make clean` | Removes marked `.build/` and compiler-only `.test-build/`; never the tracked `dist/` runtime |

Save a preview for the audit and preflight targets with
`node dist/remote.mjs push PROJECT > preview.json`, and apply records with
`node dist/remote.mjs push PROJECT --apply > runs/NAME.json 2>&1`.
After changing source or docs, run `make build` so `SOURCE-MANIFEST.json` stays current;
`npm run pack:release` and `make source` refuse a stale manifest.

## Host validation and publication

With Claude installed:

```bash
claude plugin validate . --strict
claude plugin validate .claude-plugin/plugin.json --strict
```

`ICON_MISSING` may remain a nonblocking public-directory submission advisory.
An icon is not required for this Git marketplace flow. A public plugin directory
submission is separate from publishing a Git marketplace and is not claimed here.

Use an explicitly chosen disposable host profile/project to verify discovery,
launch, `get_config`, `project_list`, and a local read without modifying production
host settings. Publish the reviewed repository through the maintainer's usual Git
workflow, then verify the exact README commands against that published source:

```bash
claude plugin marketplace add https://github.com/devsolux/remote
claude plugin install remote@devsolux-remote

codex plugin marketplace add devsolux/remote
codex plugin add remote@devsolux-remote
```

## Platform and provider release gates

Node >=22.12.0 must be on PATH. The bundle needs no npm install, compiler, native
SSH accelerator, external SSH command, or WASM sidecar. Windows private storage
requires built-in Windows PowerShell 5.1 and functioning native ACL APIs.

CI declares Node 22/24 on Linux/macOS/Windows, adds an exact Node 22.12.0 Linux
compatibility job, and uploads the Linux release ZIP. It has read-only repository
permissions and no publishing job. Check actual job
results before claiming cross-platform verification, especially Windows ownership,
ACLs, atomic editor saves, native paths, and process-tree shutdown.

Provider tests use deterministic fault doubles, real local FTP/FTPS/SFTP peers,
and the real S3 SDK with an offline terminal transport. They do not use production
accounts. Before a production release, use small disposable endpoints/accounts to verify:

- FTPS certificate validation, passive transfers, selected root, and rename behavior.
- SFTP trusted host pin, selected authentication, root containment, and server
  POSIX-rename support for existing-file replacement.
- S3-compatible conditional GET/PUT support, ETag handling, endpoint/prefix
  permissions, and unsupported-precondition failure without unsafe fallback.
- GitHub existing-branch reads and a single reviewed commit, branch protections,
  token permissions, and the documented absence of exact expected-head CAS.
- A first-sync conflict, a changed-after-preview conflict, a non-ASCII/binary file,
  ignore rules, and recovery after an interrupted partial batch.

Live account writes require the maintainer's normal authorization. They were not
performed in this workspace. Keep credential imports and live-test profiles outside
version control and the release archive. Do not publish real connection secrets
as examples, logs, or test snapshots.
