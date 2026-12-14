# Remote MCP

[![Release](https://img.shields.io/github/v/release/devsolux/remote)](https://github.com/devsolux/remote/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)](https://nodejs.org/)

**Preview-first file synchronization for AI coding agents.** Remote MCP is a
local [Model Context Protocol](https://modelcontextprotocol.io/) server and
command-line tool that keeps named local projects in sync with **FTP/FTPS, SFTP,
S3-compatible storage and GitHub**, and gives MCP clients controlled local file
and process tools.

Every change is previewed before it is applied, credentials never reach the
model, and each project carries its own explicit permissions. One bundled
runtime, `plugin/dist/remote.mjs`, serves Claude Code, Codex, Antigravity and any other
stdio MCP client.

- **Plugin** `remote` · **Marketplace** `devsolux-remote` · **Repository** [github.com/devsolux/remote](https://github.com/devsolux/remote)

## Contents

- [Highlights](#highlights)
- [Requirements](#requirements)
- [Installation](#installation)
- [Quick start](#quick-start)
- [Daily use](#daily-use)
- [Providers and authentication](#providers-and-authentication)
- [MCP tools](#mcp-tools)
- [Security model](#security-model)
- [Upgrading from 1.0.0](#upgrading-from-100)
- [Development](#development)
- [Documentation](#documentation)
- [License](#license)

## Highlights

- **Preview first.** `push` and `pull` show a plan before anything changes.
  Applying rechecks every file, and conflicts block the whole plan. Remote MCP
  never deletes files on its own.
- **Four providers.** FTP/FTPS, SFTP (on [node-ssh](https://node-ssh.com/)),
  S3-compatible storage, and GitHub, either as one non-force commit to a branch
  or as release assets.
- **No plaintext secrets.** Saved credentials are encrypted with a key held by the
  macOS Keychain, the Linux Secret Service or Windows DPAPI. There is no plaintext
  fallback, and no MCP tool can read or change credentials.
- **Reuses the logins you already have.** GitHub CLI, SSH agents (including
  Pageant), OpenSSH key files and AWS CLI profiles all work without copying
  secrets into Remote MCP.
- **Project-scoped permissions.** Every operation names a project. Local writes,
  pulls, pushes and process execution are separate opt-ins, enforced by the server
  even when a client ignores tool hints.
- **One portable runtime.** A single bundled JavaScript file that needs no
  dependencies, native modules or runtime downloads.

## Requirements

| Requirement | Needed for |
| --- | --- |
| [Node.js](https://nodejs.org/) 24 or newer | Always |
| An OS credential store: macOS Keychain (built in), Linux/BSD Secret Service with `secret-tool` (Debian/Ubuntu `libsecret-tools`, Fedora/Arch `libsecret`) and an unlocked keyring, or Windows DPAPI (built in) | Saved credentials only |
| [GitHub CLI](https://cli.github.com/) 2.40.0 or newer | Optional: GitHub remotes without a saved token |
| An SSH agent (OpenSSH, or Pageant on Windows) | Optional: SFTP agent authentication |
| An AWS CLI profile | Optional: S3 remotes on AWS endpoints |

> [!WARNING]
> Windows is not verified yet. Version 2.2.0 fixes the failures from the first
> Windows test run and 2.3.0 makes private storage checks fast there, but neither
> change has run on Windows. macOS passes the full suite, and Linux passed it on
> GitHub's Ubuntu runner for 2.1.0. See the [changelog](CHANGELOG.md) for the
> known issues.

Local file tools work without any of the optional components, without a network
connection and without a credential store.

## Installation

The repository is a plugin marketplace, and its `plugin/` folder is the plugin:
the host manifests, the prebuilt runtime `plugin/dist/remote.mjs` and its license
notices, about 2 MB in all. Hosts install it straight from GitHub with no build
step and no npm packages.

| Host | Install source | Checked in this repository |
| --- | --- | --- |
| Claude Code | `devsolux/remote` | 2.1.282 on macOS: marketplace add from GitHub, install and MCP connection |
| Codex CLI | `devsolux/remote` | 0.177.4: manifests, loader and command forms; GitHub sources follow OpenAI's documentation |
| Codex in the ChatGPT desktop app | `devsolux/remote` | Manifests and catalog; desktop route not run |
| Antigravity CLI 1.5.9+ | The `plugin/` folder of a clone or release | Portable manifest schema; CLI not run |
| Any stdio MCP client | `node /absolute/path/to/plugin/dist/remote.mjs` | Standalone bundle relocation |

The [verification record](docs/verification.md) lists exactly what was run for
each host.

### Claude Code

```bash
claude plugin marketplace add devsolux/remote
claude plugin install remote@devsolux-remote
```

Start a new session (or run `/reload-plugins`) and look for the plugin's `remote`
server in `/mcp`. To update, refresh the marketplace and the plugin, then restart:

```bash
claude plugin marketplace update devsolux-remote
claude plugin update remote@devsolux-remote
```

Remove it with `claude plugin uninstall remote@devsolux-remote`.

### Codex CLI

```bash
codex plugin marketplace add devsolux/remote
codex plugin add remote@devsolux-remote
```

Start a new session and check `/mcp` for the `remote` server. To update, run
`codex plugin marketplace upgrade devsolux-remote` and then
`codex plugin add remote@devsolux-remote` again. Remove it with
`codex plugin remove remote@devsolux-remote`.

### Codex in the ChatGPT desktop app

Register the marketplace with `codex plugin marketplace add devsolux/remote` and
restart the app. In the Plugins Directory, select **Remote MCP by Devsolux** and
install `remote`. The server runs locally, so use a local Codex session.

### Antigravity CLI

Antigravity's GitHub-URL install takes a whole repository, and this repository's
plugin lives in `plugin/`, so install that folder from a clone:

```bash
git clone https://github.com/devsolux/remote.git
agy plugin install ./remote/plugin
agy plugin list --json
```

Antigravity loads the portable `plugin.json` and `mcp.json` and ignores the
Claude-specific `.mcp.json`, which `agy plugin validate` may report as a warning.
To update, pull the clone and install again. Remove the plugin with
`agy plugin uninstall remote`.

### Other MCP clients

Any client that can start a local stdio server can run the bundle with Node.js.
Clone the repository (or extract a release ZIP, below) and configure:

- **Command:** the absolute path to your `node` executable
- **Argument:** the absolute path to `plugin/dist/remote.mjs`

For example, in DeepSeek Harness Desktop, add a server named `remote` with
transport `stdio` in the MCP settings.

### Pinned install from a release

GitHub installs follow `main`, and Claude Code updates the plugin when its version
changes. For a fixed, checksum-verified version, use a
[release](https://github.com/devsolux/remote/releases) ZIP:

```bash
curl -fLO https://github.com/devsolux/remote/releases/download/v2.3.0/remote-plugin-2.3.0.zip
curl -fLO https://github.com/devsolux/remote/releases/download/v2.3.0/remote-plugin-2.3.0.zip.sha256
shasum -a 256 -c remote-plugin-2.3.0.zip.sha256
unzip remote-plugin-2.3.0.zip
claude plugin marketplace add ./remote-plugin-2.3.0
```

Keep the extracted folder in place. It has the repository's layout, so Codex
registers it the same way (`codex plugin marketplace add ./remote-plugin-2.3.0`)
and Antigravity installs its plugin folder
(`agy plugin install ./remote-plugin-2.3.0/plugin`).

## Quick start

The host plugin and the command-line tool share the same private home,
`~/.devsolux/remote` (`%USERPROFILE%\.devsolux\remote` on Windows). Configure
Remote MCP with the CLI as the same OS user that runs the host, using the same
version as the installed plugin.

### 1. Get the command-line tool

```bash
git clone https://github.com/devsolux/remote.git
cd remote
node plugin/dist/remote.mjs --version
```

The examples below run from this directory. An extracted release ZIP works the
same way.

### 2. Create the configuration

```bash
node plugin/dist/remote.mjs init --allow-write
```

This creates `config.json` in the private home. `--allow-write` enables local file
edits and pulls; process execution stays disabled. Use `init` without the flag
for a read-only start. `init` never overwrites or elevates an existing policy;
change `allowWrite` deliberately in the file if needed.

### 3. Add a remote

Save a nonsecret definition, for example `github-remote.json`:

```json
{
  "type": "github",
  "owner": "YOUR_ACCOUNT",
  "repo": "YOUR_REPOSITORY",
  "branch": "main"
}
```

```bash
node plugin/dist/remote.mjs remote add website-origin < github-remote.json
```

The repository and branch must already exist, and each sync becomes one non-force
commit. To publish release assets instead, use `"deploy": "release"` with a
`"tag"`; see [GitHub deployers](docs/configuration.md#github-branch-and-release-deployers).

With GitHub CLI installed, Remote MCP uses it and its existing login, and nothing
else is stored:

```bash
gh auth login --hostname github.com
node plugin/dist/remote.mjs doctor
```

Without GitHub CLI, add `"credential": "github-main"` to the definition and save a
token through stdin, from a password manager or an operator-only temporary file
shaped like this:

```json
{
  "type": "github",
  "token": "REPLACE_WITH_YOUR_TOKEN"
}
```

```bash
node plugin/dist/remote.mjs credential set github-main < /private/path/github-credential.json
node plugin/dist/remote.mjs credential list
```

Credential commands print names, types and storage state, never secret values.
Keep secrets out of command arguments, configuration files, chat prompts and
version control, and delete any temporary import file afterwards. If the
credential store is locked or unavailable (for example on a headless Linux
server), commands that need it stop with guidance instead of falling back.

### 4. Register the project

```bash
node plugin/dist/remote.mjs project add website --local /absolute/path/to/website --remote website-origin --allow-push
node plugin/dist/remote.mjs --check-config
```

The project directory becomes an approved local root automatically.
`--allow-push` grants remote writes for this project only. Pulls additionally
require the global `allowWrite` and the project's `allowPull`.

### 5. Connect your MCP client

Restart the host's MCP connection after changing configuration, then ask it to
call `get_config` and `project_list` to confirm the effective permissions.
`node plugin/dist/remote.mjs doctor` checks the credential store, GitHub CLI login, SSH
agent and each remote's prerequisites without printing secrets.

## Daily use

```bash
node plugin/dist/remote.mjs project list
node plugin/dist/remote.mjs status website
node plugin/dist/remote.mjs pull website
node plugin/dist/remote.mjs pull website --apply
node plugin/dist/remote.mjs push website
node plugin/dist/remote.mjs push website --apply --message "Update website content"
```

`push` and `pull` **preview by default**. `--apply` computes a fresh preview in the
same invocation, rechecks source, target, ignore rules and baseline, and then
transfers without an interactive prompt. In MCP, call `sync_plan`, review every
page with `sync_plan_details`, then pass that session's plan ID to `sync_apply`.
Plans are single-use, expire, and are refused if the remote's identity changed
since the preview.

Conflicts block the whole plan. To choose the source version deliberately,
preview with `--overwrite-conflicts`, review the proposed overwrites, then apply
with the same flag. There are **no automatic deletions**. An interrupted batch can
leave completed transfers, so check `status` before retrying.

Each project has its own directory, remote, permissions and baseline:

```bash
node plugin/dist/remote.mjs remote add assets-origin < s3-remote.json
node plugin/dist/remote.mjs project add assets --local /absolute/path/to/assets --remote assets-origin --allow-push
node plugin/dist/remote.mjs push assets
```

Status and planning read bounded remote file contents to compare hashes, so they
cost network traffic. See [synchronization](docs/sync.md) for first-sync
conflicts, ignore rules, binary files and provider guarantees.

## Providers and authentication

| Provider | Authentication | Write behavior |
| --- | --- | --- |
| **FTP/FTPS** | Saved username and password | Verified TLS by default (explicit or implicit FTPS). Plain FTP requires `"secure": false` and `"allowInsecure": true`, and exposes credentials on the network. |
| **SFTP** | Saved password or private key, an SSH agent (`SSH_AUTH_SOCK`, `agentSocket`, the Windows OpenSSH pipe or Pageant), or a `privateKeyPath` key file checked like OpenSSH | The server's SHA-256 host key must be pinned; unknown keys are never accepted. Each connection offers exactly one method. |
| **S3-compatible** | Saved access key (optional session token and expiration), or an AWS CLI profile (`awsProfile`, AWS endpoints only) | Explicit endpoint and region, HTTPS unless `allowInsecure` is set, and conditional writes without an unconditional fallback |
| **GitHub** | GitHub CLI login (preferred whenever `gh` is installed) or a saved token; GitHub Enterprise Server and GHE.com are supported | `branch`: one non-force commit to an existing branch. `release`: create-only asset uploads, staged replacement and digest-verified downloads. |

When GitHub CLI is installed but broken, outdated, signed out or in an unsafe
location, Remote MCP reports an error instead of silently switching to the HTTP
API. See [configuration](docs/configuration.md) for complete definitions,
credential shapes, Windows stdin examples and `privateKeyPath` forms.

## MCP tools

All **22 tools** are always discoverable; the server enforces permissions even when
a client ignores tool annotations.

| Capability | Tools |
| --- | --- |
| Effective policy | `get_config` |
| Named projects and remote reads | `project_list`, `project_status`, `remote_list`, `remote_read_file` |
| Reviewed synchronization | `sync_plan`, `sync_plan_details`, `sync_apply` |
| Local reads and search | `read_file`, `read_multiple_files`, `get_file_info`, `list_directory`, `search_files` |
| Local writes | `write_file`, `edit_block`, `create_directory`, `move_file` |
| Owned processes | `start_process`, `read_process_output`, `interact_with_process`, `terminate_process`, `list_sessions` |

Local paths are absolute or relative to the first approved root; remote paths are
POSIX paths relative to the project's remote root or prefix. Replacing a local
file requires the hash of the version you read. See [tool contracts](docs/tools.md).

## Security model

- **Nothing is allowed by default.** Without configuration there are no approved
  roots and no remote access. The working directory is never an implicit root,
  and malformed configuration stops the server.
- **Credentials stay out of reach.** No MCP tool changes policy, reads or writes
  credentials, or registers projects. File tools cannot touch the private home,
  the installed runtime or common credential locations (`~/.ssh`, `~/.aws`,
  GitHub CLI's configuration, keychains), even inside an approved root.
- **Private storage is checked.** POSIX uses `0700`/`0600`; Windows uses a protected
  ACL for the current user and SYSTEM. Insecure ownership, links and hard links
  are refused.
- **Process execution is a separate opt-in.** With `allowExec`, programs run with
  your OS account's authority and are **not** confined to approved roots; like any
  program you run, they can use your credential store, SSH agent and GitHub CLI
  login.
- **Transport security is not relaxed silently.** TLS certificates are always
  verified and SSH host keys must be pinned. Unencrypted FTP or HTTP needs an
  explicit `allowInsecure` in the remote's definition.

`REMOTE_MCP_HOME` or `--config /absolute/private/policy.json` selects another
private home. Read the [security boundary](SECURITY.md) for the complete model and
its limits, and report vulnerabilities privately as described there.

## Upgrading from 1.0.0

Version 2.0.0 no longer reads the plaintext `credentials.json` used by 1.0.0.
Add each credential again with `node plugin/dist/remote.mjs credential set NAME`
(through stdin), delete the old `credentials.json` from the Remote MCP home, and
rotate those secrets: deleting a file does not erase copies on SSDs, in snapshots
or in backups. Remote definitions refer to credentials by name, so they work
again once each credential is re-added, and sync baselines carry over. See the
[changelog](CHANGELOG.md) for all changes.

## Development

```bash
make setup          # install the pinned toolchain (network)
make check          # types, all tests, bundle reproducibility, manifests, schemas
make build          # rebuild plugin/ (runtime and manifests), schemas and SOURCE-MANIFEST.json
make dist           # client plugin ZIP and SHA-256 checksum in .build/
make ci             # gate before every push: check plus generated-file drift
make security       # gitleaks over git history; trivy on lockfiles, secrets, config
make audit          # npm audit of the locked dependency tree (network)
make hooks          # install the pre-commit and pre-push git hooks
```

`make help` lists every target. The tests cover strict TypeScript, the file,
process, MCP and sync services, real loopback FTP/FTPS and SFTP transfers, S3
endpoint isolation, both GitHub transports, standalone bundle relocation, and
offline validation against the pinned Agent Plugins schemas.

`package.json` is the only version authority. `plugin/` is generated and committed
so hosts can install from GitHub; rebuild it with `make build` and commit it with
the source change that produced it. It never holds a `package.json` or lockfile,
so hosts install no npm packages.

All verification runs locally; the repository has no GitHub Actions workflows.
After `make hooks` (needs `pre-commit`, `gitleaks` and `trivy`), every commit scans
the staged changes with gitleaks and type-checks, and every push runs `make ci` and
`make security`. The scan exceptions in `.gitleaks.toml` and `.trivyignore.yaml` are
limited to reviewed files and one rule each. Coding agents follow
[AGENTS.md](AGENTS.md); maintainers follow the [release procedure](docs/releasing.md).

## Documentation

- [Configuration and credentials](docs/configuration.md)
- [Synchronization and daily workflows](docs/sync.md)
- [Architecture](docs/architecture.md)
- [Tool contracts](docs/tools.md)
- [Security boundary](SECURITY.md)
- [Verification record](docs/verification.md)
- [Release procedure](docs/releasing.md)
- [Changelog](CHANGELOG.md)

## License

[MIT](LICENSE). Bundled third-party licenses are listed in
[`plugin/dist/THIRD_PARTY_LICENSES.txt`](plugin/dist/THIRD_PARTY_LICENSES.txt); see also
[NOTICE](NOTICE).
