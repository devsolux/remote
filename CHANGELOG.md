# Changelog

## 2.4.0 — 2026-12-14

Security fixes for sync and file tools, a clearer error for a public key used as
`privateKeyPath`, and README deployment examples. Configuration and credentials
are unchanged from 2.3.0; `project_status` and sync plans can now report the
status `private_key`.

### Known issues

- Windows is still unverified: neither the 2.2.0 and 2.3.0 Windows changes nor
  this release has run on Windows.

### Security fixes

From a white-box review using the bughunter Node.js hunting classes (prototype
pollution, command injection, path traversal and `/proc` reads, template
injection). No prototype pollution, shell injection or template sinks were
found; these gaps were:

- Sync now excludes private keys by **content** as well as by name. A file that
  starts with a PEM `PRIVATE KEY` header or a PuTTY key header, under any name
  (for example `deploy/backup_ed25519`), was previously pushed, pulled and shown
  by `remote_read_file` unless its name matched a known key name. Such a path
  is now reported with the new status `private_key` by path only, never
  transferred in either direction, and refused by `remote_read_file`.
- More mandatory exclusions by name: PKCS#12, Java and KeePass key stores
  (`*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.kdbx`) and tool credential files
  (`.my.cnf`, `.s3cfg`, `.boto`, `.dockercfg`, `.terraformrc`, `terraform.rc`,
  `.vault-token`).
- File tools and pull now refuse other MCP hosts' project server definitions,
  which name commands those hosts start: `.vscode/mcp.json`, `.cursor/mcp.json`
  and `.gemini/settings.json`, like `.mcp.json` and `.codex/config.toml` before.
- On macOS, refusals of private storage, credential locations and protected
  files now ignore letter case and Unicode form, as macOS volumes do by default.
  A credential folder created after startup with other letter case (`~/.AWS`)
  was readable by file tools until the next restart.

### Other changes

- SFTP `privateKeyPath` now refuses a public key with the fix instead of a
  misleading error. A path ending in `.pub` is refused when the remote is added
  (and by `doctor`), and a key file whose contents are an OpenSSH, RFC 4716 or
  PEM public key is refused before connecting. Previously a `.pub` file failed
  the `chmod 600` check, or, once made private, was reported as an unsupported
  private key format.
- README: deployment examples for the GitHub branch deployer with SFTP (SSH
  agent or a `privateKeyPath` key file) and the GitHub release deployer with
  FTPS.

## 2.3.0 — 2026-12-14

Faster private storage checks on Windows. The tools, configuration and
credentials are unchanged from 2.2.0.

### Known issues

- Windows is still unverified: neither the 2.2.0 fixes nor this change has run on
  Windows. If the long-lived checker does not answer there, the first check waits
  up to 15 seconds, then that check and every later one fall back to the 2.2.0
  behaviour (one PowerShell process each, about a second), so commands are slow
  but still correct.

### Changes

- Windows private storage is no longer slow. Each private file step needs an ACL
  check, and each check used to start Windows PowerShell (about a second; a JSON
  write runs about 7 checks). One PowerShell process now answers all checks of a
  Remote MCP process: it starts on first use, answers each later check in
  milliseconds and stops after 30 idle seconds. The checks themselves are
  unchanged, except that an unknown action is now refused.
  - Only an explicit `ok` for the request just sent passes. A checker that stops
    answering, exits or answers out of turn is stopped and not used again; each
    check then runs in its own PowerShell process, as before.
  - The checker runs in `System32`, so it never holds a user or project folder
    open.
  - The ACL code moved from `src/profile-store.ts` to `src/windows-acl.ts`, with
    tests that run its client against a fake checker on every platform.
  - Not yet run on Windows.

## 2.2.0 — 2026-12-14

Fixes for the Windows failures found in 2.1.0, and local-only verification. The
tools, configuration and credentials are unchanged from 2.1.0.

### Known issues

- Windows is still unverified. The fixes below were made from the log of the first
  Windows test run and have not run on Windows yet; the cause of the DPAPI helper
  timeout was not found.
- On Windows every private file check starts Windows PowerShell, which takes about
  a second, so commands that touch private storage are slow there.

### Windows fixes

- Private storage accepted only files owned by the current user. Windows makes
  BUILTIN\Administrators the owner of files an elevated administrator creates, so
  a config file saved by an editor in an elevated session was refused. That owner
  is now accepted, as OpenSSH for Windows does. Access is still limited to this
  user and SYSTEM.
- A Windows ACL check that PowerShell did not finish in time was reported as a
  permission problem. The limit is now 30 seconds, like the other OS helpers, and
  a timeout says so.
- A second operation now waits up to 30 seconds on Windows (5 elsewhere) for a busy
  private lock. Each private file step there runs PowerShell, so a normal locked
  section can exceed 5 seconds.
- The DPAPI helper hung until its time limit on the Windows runner. It now reads its
  request before loading anything and runs with the same minimal environment as the
  ACL helper, which works on that runner.
- Tests: the MCP protocol test stops its server before removing its folder (a
  failed removal had skipped the server shutdown and kept the test run alive for 28
  minutes). The startup test now writes its config in a private folder. The GitHub
  CLI and doctor tests pass the Windows install locations that trust a fake `gh`,
  and the doctor test expects the OpenSSH named pipe on Windows.

### Other changes

- Verification is local-first and GitHub Actions bills nothing: the CI workflow is
  removed. `make ci` is the full offline gate (`make publish-check` is now an
  alias), `make security` runs gitleaks over the git history and trivy on both
  lockfiles (bundled dev dependencies included), secrets and configuration, and
  `make audit` runs npm audit.
  - `make hooks` installs pre-commit hooks from `.pre-commit-config.yaml`. Commits
    get a staged-change gitleaks scan and a type check; pushes get `make ci` and
    `make security`.
  - `.gitleaks.toml` and `.trivyignore.yaml` hold the reviewed exceptions, one
    rule per named file: source-manifest digests, PEM detection literals, ssh2's
    public probe key in the bundle, and the FTPS test fixture's throwaway key.

## 2.1.0 — 2026-12-14

Installable straight from GitHub, with the plugin in its own `plugin/` folder.
The tools, configuration and credentials are unchanged from 2.0.0.

### Upgrading

- A stdio client configured with the path to `dist/remote.mjs` in a clone of this
  repository needs the new path, `plugin/dist/remote.mjs`. Plugin installs through
  a marketplace need no change.

### Known issues

- The test suite does not pass on Windows yet. The first Windows CI run of the
  2.0.0 code failed 8 tests and timed out in a ninth file: the DPAPI helper timed
  out, private storage in a new folder failed the Windows ACL check, and a child
  process still held a test folder at cleanup. Treat Windows as unverified.

### Changes

- The repository installs directly from GitHub: `claude plugin marketplace add
  devsolux/remote` and `codex plugin marketplace add devsolux/remote` get a working
  plugin with the prebuilt runtime. CI fails when a fresh build differs from the
  committed files.
- The plugin moved into its own `plugin/` folder: the host manifests,
  `plugin/dist/remote.mjs`, its license inventory, and copies of `LICENSE` and
  `NOTICE`. The repository root is now only the marketplace, so hosts copy about
  2 MB instead of the whole repository, and Claude Code no longer installs about
  95 MB of development packages from the root `package.json` and lockfile.
  Packaging validation rejects any `package.json`, lockfile or other unexpected
  file in `plugin/`.
  - Run the CLI as `node plugin/dist/remote.mjs` from a clone.
  - Antigravity installs the `plugin/` folder of a clone
    (`agy plugin install ./remote/plugin`); its GitHub-URL install takes only a
    plugin at the repository root.
  - Release ZIPs mirror the repository layout from the next release on.
  - `make clean` removes a stale root `dist/` from earlier builds and keeps
    `plugin/`.
- The README is rewritten around GitHub installation, with the verification status
  of each host.
- Fixed two test failures seen only on CI runners: gh discovery assumed no `gh` in
  `/usr/bin` (GitHub's Ubuntu image ships one), and the SSH agent fixture could
  wait without a deadline (it now fails fast and logs each step).

## 2.0.0 — 2026-12-14

Security and reliability upgrade, SFTP on node-ssh, and a GitHub release deployer.
This is a major version because 1.0.0 saved credentials are no longer read; see
the breaking changes below.

### Breaking changes

- Saved credentials are no longer read from or written to a plaintext
  `credentials.json`. Add each credential again with `credential set` (stdin), then
  delete the old `credentials.json` from the Remote MCP home and rotate those
  secrets: deleting a file does not erase copies on SSDs, in snapshots or backups.

### Credentials

- Saved credentials are encrypted (AES-256-GCM, Node's built-in crypto) in
  `credentials.vault.json` under a per-home random key held by the OS: the macOS
  login keychain, the Linux/BSD Secret Service (`secret-tool`), or Windows DPAPI. A
  locked or unavailable store fails with guidance; there is no plaintext fallback.
  No native module, compiled helper or download was added.
- `credential set` reports whether it replaced an entry; `credential list` adds update
  times and the storage state. S3 credentials accept an `expiration`.
- New `doctor` command: nonsecret diagnostics for runtime, installation hash,
  configuration, credential store and vault key, GitHub CLI version and login, SSH
  agent, and per-remote prerequisites (GitHub deploy mode, SFTP key file state).

### Providers

- GitHub has two deployers. `"deploy": "branch"` (the default, the previous
  behavior) publishes one non-force commit to an existing branch.
  `"deploy": "release"` publishes files as the assets of the release named by `tag`:
  verified downloads (size and SHA-256 digest), create-only uploads, and staged
  replacement (upload under a temporary name, recheck, delete, rename). The release
  is created only with `createRelease` (a draft unless `draft: false`); releases are
  never deleted and tags never moved. Push previews refuse names that cannot be
  release assets.
- GitHub uses GitHub CLI (`gh api`) whenever it is installed, with its own login or
  an explicitly configured token passed only to the `gh` child process, and falls
  back to the built-in HTTP client only when `gh` is absent. A broken (dangling
  link, not executable), outdated (< 2.40.0), unauthenticated or untrusted `gh` is
  an error, never a silent switch. `gh` is found at runtime in absolute `PATH`
  entries and standard install locations, can be pinned with `githubCliPath`, runs
  as its resolved path, and is refused inside approved roots, projects or the Remote
  MCP home, or when another user could replace it (the file or any directory above
  it; Windows: outside the standard install locations). It runs without a shell,
  prompts or inherited token/host variables. `transport` (`auto`, `cli`, `api`)
  selects explicitly. GitHub Enterprise Server and GHE.com are supported through
  `gh --hostname`.
- GitHub rate limits (429, or 403 with rate-limit headers) are retried at most twice
  for reads and object creation; branch updates and release changes are never
  retried. A 403 without rate-limit headers is reported as a permission or rule
  refusal.
- SFTP now uses [node-ssh](https://node-ssh.com/) 14.0.0 (over the same pure-
  JavaScript `ssh2` protocol stack); `src/` no longer imports `ssh2` directly. It
  adds `auth: "agent"` (`SSH_AUTH_SOCK`, `agentSocket`, the Windows OpenSSH pipe, or
  `"pageant"` on Windows) and `auth: "privateKeyPath"`: `~/`, absolute POSIX and
  Windows paths, with OpenSSH's ownership and permission rules (POSIX modes, Windows
  ACLs); encrypted files must go through an agent. Each connection offers exactly one
  method. Stored private keys are checked before connecting, and authentication
  failures report `ACCESS_DENIED` naming the method.
- S3 adds `awsProfile` for named AWS CLI profiles, sent only to AWS-operated HTTPS
  endpoints; there is still no ambient or default-chain fallback.

### Synchronization and file safety

- Plans are bound to the remote's authenticated identity and transport
  guarantees; a changed credential, `gh` account, SSH method or transport between
  preview and apply refuses the plan.
- Applies to the same FTP/SFTP server, S3 bucket, GitHub branch or GitHub release
  are serialized across projects and processes with a destination lock.
- Pull refuses to write `.mcp.json`, `.claude/settings*.json`, `.claude/hooks/` and
  `.codex/config.toml` (previously only MCP file tools refused them), so remote
  content cannot install host hooks or MCP servers. Exclude or review such paths.
- Mandatory sync exclusions add `.gnupg/`, `.pgpass`, `.pypirc`, GitHub CLI's
  `gh/hosts.yml`, `.docker/config.json`, `.kube/config`, and Remote MCP vault files.
- MCP file tools deny well-known credential locations (`~/.ssh`, `~/.aws`, `~/.gnupg`,
  GitHub CLI, Docker, Kubernetes, cloud CLIs, keychains, DPAPI directories, and
  configured SFTP `privateKeyPath` files) even inside an approved root.
- A baseline matches only its exact project and remote definition (authentication
  settings excepted); there is no compatibility path for older baseline bindings.
- Remote snapshots read file contents with bounded concurrency (four requests).

### Tests and tooling

- New suites cover the vault, OS backends (with fake runners on every platform and
  a real throwaway macOS keychain), GitHub CLI discovery and trust, environment,
  subprocess bounds, HTTP/CLI transport parity for both GitHub deployers, SFTP over
  node-ssh with agent and `privateKeyPath` authentication against a real loopback
  SSH server and SSH agent protocol, S3 profiles and expiration, plan identity
  binding, destination locking, pull guards, doctor output, and the MCP registry's
  lack of credential surfaces. Subprocess tests that store credentials use a
  test-only entry point, so the suite never writes to a developer's real OS
  credential store.
- CI runs `npm run check` on Ubuntu, macOS and Windows with pinned actions.
- `AGENTS.md` (imported by `CLAUDE.md`) documents the main-only workflow, commands,
  generated files and security rules for AI coding agents.
- The build's license inventory records `shell-escape@0.2.0` (a node-ssh
  dependency that declares MIT without shipping a license file) from an explicit,
  version-pinned allowlist.
- Fixed an intermittent test-fixture failure caused by ssh2 occasionally generating
  an ed25519 key its own parser rejects.

## 1.0.0 — 2026-12-14

First standalone Remote MCP release for Claude Code and Codex CLI, with a local
operator CLI. Requires Node.js 24 or newer.

- One bundled stdio server with 22 tools for local files, owned processes, named
  projects, remote reads, and reviewed synchronization over FTP/FTPS, SFTP,
  S3-compatible storage, and GitHub.
- Preview-first, binary-safe synchronization with hash-based baselines, explicit
  conflict selection, bounded plans, and no automatic deletions. Interrupted
  applies report confirmed progress within the output budget. Cancelling an apply
  waiting on a project lock prevents a provider connection. Preview and apply
  detect file conflicts with empty remote directories.
- Private configuration, separate credentials, per-project state, and independent
  opt-ins for local writes, execution, and remote pushes. Baselines survive
  permission changes and credential renames that leave the remote location intact.
- Mandatory exclusions protect credential files, Git internals, and host
  configuration. File operations check file identity, portable names, and links.
  Windows uses native ACLs and accepts UTF-8 BOMs in private JSON.
- S3 requests use the configured endpoint and region. Provider tests cover
  conditional writes and real loopback FTP/FTPS and SFTP sessions.
- Claude Code and Codex CLI marketplace packaging uses one runtime and pinned
  Agent Plugins schemas. Checks cover duplicate keys, package containment,
  relocated launches, and reproducible archives. The README lists the verification
  status for each host.
- Updated the locked dependencies and SDK probe. `make dist` builds the client
  ZIP and SHA-256 checksum. The runtime and licenses in `dist/` are generated
  locally. `make clean` clears repository-local build output, archives, coverage,
  and caches. Release checks run through the Makefile.

See the [verification record](docs/verification.md).
