# Remote MCP

**Plugin `remote` · Marketplace `devsolux-remote`**

Remote MCP gives local MCP clients controlled file and process tools, plus
named projects that synchronize with **FTP/FTPS, SFTP, S3-compatible storage, and
GitHub**. One bundled TypeScript runtime serves clients over MCP stdio. You can
also inspect, preview, and apply synchronization from the command line.

Connections, project definitions, credentials, and sync state belong to the OS
user under **`~/.devsolux/remote`**. Saved secrets are encrypted with a key held by
the **OS credential store** (macOS Keychain, Linux Secret Service, Windows DPAPI),
and remotes can instead reuse your **SSH agent**, **AWS CLI profiles**, or
**GitHub CLI login**. Every remote operation names a project; there is no shared
“active project” to switch accidentally.

## Installation

Build the distributable from a source checkout with `make setup` once and
`make dist`. The target writes the plugin ZIP and SHA-256 checksum in `.build/`.
If you already have the ZIP, extract it and open its top-level package directory.
That directory contains the marketplace files and the bundled `dist/remote.mjs`.
The clients below need **Node.js 24 or newer** on the machine that runs the server.
See the [host contract record](docs/verification.md#host-contracts-2026-12-14) for
the checks performed on each route.

### Claude Code

The host contract was checked on Claude Code **2.1.282** on macOS ARM64. The
native manifest and `.mcp.json` expose one local stdio server at user scope.

```bash
claude plugin marketplace add "$PWD"
claude plugin install remote@devsolux-remote
claude plugin list
```

Start a new session or run `/reload-plugins`. In `/mcp`, look for the plugin's
`remote` server. To update, replace the extracted package or rebuild the
checkout at the registered path, then reload. Remove the plugin with
`claude plugin uninstall remote@devsolux-remote`.

### Codex CLI

The host contract was checked on Codex CLI **0.177.4** on macOS ARM64. The
marketplace entry is manually installed and resolves to the portable Agent
Plugins 1.0.0 manifest and its bundled local stdio server.

```bash
codex plugin marketplace add "$PWD"
codex plugin add remote@devsolux-remote
codex plugin list
```

Start a new CLI session and check `/mcp` for the plugin's `remote` server. To
update, replace the extracted package or rebuild the checkout at the registered
path and rerun `codex plugin add remote@devsolux-remote`. Remove the plugin with
`codex plugin remove remote@devsolux-remote`.

### Antigravity CLI

Antigravity CLI **1.5.9 or newer** documents local installation of Agent Plugins
1.0.0 and discovers the bundled stdio server from `mcp.json`. Run these commands
from the extracted package directory.

```bash
agy plugin validate "$PWD"
agy plugin install "$PWD"
agy plugin list --json
```

Check the `remote` plugin entry for its MCP server. The validator can warn about
the Claude-specific `.mcp.json`, which Antigravity ignores. Remove the plugin
with `agy plugin uninstall remote`. The route was checked against the published
contract. [Build plugins](https://antigravity.google/docs/build-plugins/#warnings-in-multi-tool-repositories) ·
[CLI plugin commands](https://antigravity.google/docs/plugins/?tab=cli).

### DeepSeek Harness Desktop

The **0.3.0-rc.2 prerelease** documents a Settings-managed stdio route. In
Desktop's MCP settings, add a server named `remote` with transport `stdio`, the
absolute path to your Node.js executable as the command, and one argument
containing the absolute path to the extracted `dist/remote.mjs`. Keep the
extracted folder at that path. Use the same settings to check the connection,
change the path for an update, or remove the server. This route uses a manually
configured MCP connection. Native Desktop bundle installation remains unverified.
[Desktop release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.2) ·
[MCP manager](https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/mcp/mcp-manager/README.md).

### Other hosts

For **Codex in the ChatGPT desktop app**, register the extracted directory with
`codex plugin marketplace add "$PWD"` and restart the app. In the Plugins
Directory, select **Remote MCP by Devsolux** and install `remote`. Use a local
Codex session for the stdio server. The desktop route was checked against the
published contract. [OpenAI local marketplace setup](https://developers.openai.com/plugins/build/plugins#build-your-own-curated-plugin-list) ·
[OpenAI local stdio packaging](https://developers.openai.com/plugins/deploy/desktop-only).

Other local stdio MCP clients can start the same bundle with Node.js. The
standalone CLI is also available from the extracted package.

## Set up a project

Run the following from an extracted release or a built source checkout. The examples use
`node dist/remote.mjs`, so they do not depend on a published npm package or a
particular host's plugin-cache location. Setup and host runtime must use the same
OS account and Remote MCP home.

### 1. Create private configuration

```bash
node dist/remote.mjs init --allow-write
```

This creates `~/.devsolux/remote/config.json`. On Windows the location is
`%USERPROFILE%\.devsolux\remote\config.json`. `--allow-write` explicitly enables
local file edits and pulls for the new configuration. Execution stays disabled.
Use `init` without this flag for an initially read-only setup.

`init` never overwrites an existing policy. Running `init --allow-write` against
an existing configuration does **not** elevate it; edit `allowWrite` deliberately
in the operator-owned file if needed.

### 2. Add a connection and its authentication

For example, save this nonsecret GitHub definition as `github-remote.json`:

```json
{
  "type": "github",
  "owner": "YOUR_ACCOUNT",
  "repo": "YOUR_REPOSITORY",
  "branch": "main"
}
```

The repository and branch must already exist. Each sync becomes one non-force
commit on that branch. To publish files as **release assets** instead, use
`"deploy": "release"` with a `"tag"`; see
[GitHub deployers](docs/configuration.md#github-branch-and-release-deployers).
Add the definition:

```bash
node dist/remote.mjs remote add website-origin < github-remote.json
```

With [GitHub CLI](https://cli.github.com/) installed, Remote MCP uses it and its
existing login; nothing else is stored:

```bash
gh auth login --hostname github.com
node dist/remote.mjs doctor
```

Without GitHub CLI, add `"credential": "github-main"` to the definition and save a
token. Supply credential objects through stdin from a password manager or an
operator-only temporary file. The JSON shape is:

```json
{
  "type": "github",
  "token": "REPLACE_WITH_YOUR_TOKEN"
}
```

```bash
node dist/remote.mjs credential set github-main < /private/path/github-credential.json
node dist/remote.mjs credential list
```

Credential commands return names, types and storage state, never secret values.
Actual secrets must not appear in command arguments, project configuration, chat
prompts, or version control. Saved credentials are encrypted in
`credentials.vault.json`; the key lives in the OS credential store, and nothing is
stored in plaintext. If the store is unavailable or locked (for example on a
headless Linux server), commands that need it fail with guidance instead of
falling back. Remove any temporary import file after use.
See [configuration](docs/configuration.md) for Windows stdin examples, SFTP with an
SSH agent or a `privateKeyPath` key file, AWS profiles, GitHub Enterprise, GitHub
release deployment, and complete definitions for all four providers.

### 3. Name the local project

Create the local directory first, then register it:

```bash
node dist/remote.mjs project add website --local /absolute/path/to/website --remote website-origin --allow-push
node dist/remote.mjs --check-config
```

The project directory automatically becomes an approved local root. No duplicate
`roots` entry is needed. `--allow-push` explicitly grants remote writes for this
project. Pull also requires global `allowWrite` and project `allowPull`.

Restart the host's MCP connection after changing configuration. Ask it to call
`get_config` and `project_list` to inspect the effective permissions. Credentials
are decrypted for each new remote connection; already-running requests may retain
the credential they started with. `node dist/remote.mjs doctor` reports the
credential store, GitHub CLI login, SSH agent and per-remote prerequisites without
printing secrets.

## Daily use

```bash
node dist/remote.mjs project list
node dist/remote.mjs status website
node dist/remote.mjs pull website
node dist/remote.mjs pull website --apply
node dist/remote.mjs push website
node dist/remote.mjs push website --apply --message "Update website content"
```

`push` and `pull` **preview by default**. `--apply` prints a fresh preview in that
invocation, rechecks source/target/ignore rules/baseline, and then transfers without
an interactive confirmation prompt. A preview from an earlier CLI invocation is
not a durable authorization token. In MCP, use `sync_plan`, inspect all pages with
`sync_plan_details`, and then pass that session's plan ID to `sync_apply`.

Conflicts block the whole plan. To choose the source version deliberately, first
preview with `--overwrite-conflicts`, inspect the proposed overwrites, then use
the same flag with `--apply`. There are **no automatic deletions**. An interrupted
batch can leave completed transfers; inspect status again before retrying.

A second project has its own local directory, named connection, permissions, and
baseline:

```bash
node dist/remote.mjs remote add assets-origin < s3-remote.json
node dist/remote.mjs project add assets --local /absolute/path/to/assets --remote assets-origin --allow-push
node dist/remote.mjs status assets
node dist/remote.mjs push assets
```

See [sync behavior](docs/sync.md) for first-sync conflicts, deletion handling,
ignore rules, binary files, state files, and provider-specific guarantees. Status
and planning read bounded remote file content to compare hashes; they are not
metadata-only or free of network cost.

## What is available

All **22 MCP tools** are discoverable. Services enforce permissions even when a
host or model ignores tool annotations.

| Capability | Tools |
| --- | --- |
| Effective policy | `get_config` |
| Named projects and remote reads | `project_list`, `project_status`, `remote_list`, `remote_read_file` |
| Reviewed synchronization | `sync_plan`, `sync_plan_details`, `sync_apply` |
| Local reads and search | `read_file`, `read_multiple_files`, `get_file_info`, `list_directory`, `search_files` |
| Local writes | `write_file`, `edit_block`, `create_directory`, `move_file` |
| Owned processes | `start_process`, `read_process_output`, `interact_with_process`, `terminate_process`, `list_sessions` |

Local paths are absolute or relative to the first approved root. Remote paths
are portable POSIX paths relative to the selected project's configured remote
root or prefix. File previews require UTF-8 text; synchronization preserves binary
bytes. Read hashes identify the complete exact file contents. Replacing local
text requires `expected_hash`; exact edits additionally verify the occurrence
count. See [tool contracts](docs/tools.md).

## Permissions and storage

The default file is `~/.devsolux/remote/config.json` on every supported OS family.
`REMOTE_MCP_HOME` can select another absolute private directory. An explicit
`--config /absolute/private/policy.json` puts credentials and state beside that
file; if both a custom home and explicit config are supplied, their directories
must agree. Global CLI options precede commands.

```bash
node dist/remote.mjs --config /absolute/private/policy.json --check-config
node dist/remote.mjs --config /absolute/private/policy.json status website
```

- Missing configuration grants no roots or remote access. Cwd is never an implicit
  approved root; malformed configuration prevents startup.
- Configured project directories are existing canonical directories. Their roots
  cannot overlap the private Remote MCP home.
- File tools cannot read private configuration, credentials, or baseline state,
  or mutate that directory or the installed runtime. Common credential locations
  (`~/.ssh`, `~/.aws`, GitHub CLI's configuration, keychains) are denied too. No MCP
  tool changes policy, creates or reads credentials, or registers projects.
- Private directories/files use `0700`/`0600` on POSIX. Windows uses a protected
  ACL for the current user and SYSTEM through built-in Windows PowerShell;
  insecure ownership/permissions, symlinks, and hardlinked private files fail.
- `allowExec` is a separate explicit opt-in. Programs run with OS-user authority,
  inherit the environment, and are **not confined by file-tool roots**. Like any
  program you run, they can use the OS credential store, SSH agent and GitHub CLI
  login, or change configuration, when OS permissions allow it.

See [configuration reference](docs/configuration.md) and the
[security boundary](SECURITY.md) for the complete policy and practical limits.

## Architecture and distribution

One package contains a strict immutable policy layer, private profile store,
local file/process services, a sync planner, and a small adapter per provider.
Claude/Codex manifests launch the same bundle. The host's model chooses tools;
Remote MCP does not run another agent or reasoning model.

The server is local stdio and makes outbound requests to operator-configured
providers. It does not provide a hosted HTTP MCP endpoint, vendor relay, remote
computer agent, or web-chat execution service. Desktop/plugin support remains
host-dependent; see [architecture](docs/architecture.md).

## Develop and verify

```bash
make setup
make dist
make check
```

`make help` lists the same steps as Makefile targets (`make setup`, `make check`,
`make release`, `make doctor`, and others); see [releasing](docs/releasing.md#maintenance-targets).

The check runs strict TypeScript, file/process/MCP and sync tests, deterministic
provider tests, real loopback FTP/FTPS and SFTP transfers, S3 SDK endpoint isolation,
standalone bundle relocation, offline validation against the pinned Agent Plugins
schemas, and reproducible bundle comparison.
The release uses one bundled JavaScript artifact with pinned
SDK/provider libraries and generated third-party notices. SFTP uses
[node-ssh](https://node-ssh.com/) over the pure-JavaScript `ssh2` protocol stack;
optional SSH native accelerators are omitted.

`dist/` is generated locally and ignored by Git. The plugin ZIP carries the
runtime and third-party notices so clients can install from the extracted package.
`make dist` packages the client payload from an allowlist that excludes credentials,
state, caches, and dependencies. `make release` also creates a
complete source ZIP. [Verification](docs/verification.md) records the platforms
and checks actually exercised, including the limits of host validation.
See [release steps](docs/releasing.md) for publication and deployment checks.

## Documentation

- [Configuration, credential examples, and setup](docs/configuration.md)
- [Synchronization and daily workflows](docs/sync.md)
- [Architecture](docs/architecture.md)
- [Tool contracts](docs/tools.md)
- [Security boundary](SECURITY.md)
- [Verification](docs/verification.md)
- [Release procedure](docs/releasing.md)

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE). The release ZIP includes the
bundled dependency licenses in `dist/THIRD_PARTY_LICENSES.txt`.
