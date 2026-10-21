# Remote MCP

**Version 1.0.0 · Plugin `remote` · Marketplace `devsolux-remote`**

Remote MCP gives Claude and Codex controlled local file and process tools, plus
named projects that synchronize with **FTP/FTPS, SFTP, S3-compatible storage, and
GitHub**. One bundled TypeScript runtime serves both hosts over MCP stdio. You can
also inspect, preview, and apply synchronization from the command line.

Connections, project definitions, credentials, and sync state belong to the OS
user under **`~/.devsolux/remote`**. Every remote operation names a project;
there is no shared “active project” to switch accidentally.

## Install

Prerequisites: **Node.js 22.12.0 or newer on PATH**, Git for the Git marketplace,
and a host with plugin marketplace support. The repository includes
`dist/remote.mjs`; end users do not run npm install or compile TypeScript.

### Claude Code

```bash
claude plugin marketplace add https://github.com/devsolux/remote
claude plugin install remote@devsolux-remote
```

### Codex

```bash
codex plugin marketplace add devsolux/remote
codex plugin add remote@devsolux-remote
```

These commands resolve the prepared manifests when this project's contents are
published at **https://github.com/devsolux/remote**. This release preparation does
not itself publish GitHub or npm content or install anything into a host account.

## Set up a project

Run the following from an extracted release or source checkout. The examples use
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

### 2. Add a connection and its separate credential

For example, save this nonsecret GitHub definition as `github-remote.json`:

```json
{
  "type": "github",
  "owner": "YOUR_ACCOUNT",
  "repo": "YOUR_REPOSITORY",
  "branch": "main",
  "credential": "github-main"
}
```

The repository and branch must already exist. Add the definition:

```bash
node dist/remote.mjs remote add website-origin < github-remote.json
```

Supply a credential object through stdin from a password manager or an
operator-only temporary file. Its JSON shape is:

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

Credential commands return names and types, never secret values. Actual secrets
must not appear in command arguments, project configuration, chat prompts, or
version control. The stored `credentials.json` is **plaintext protected by OS
permissions**, not encrypted or backed by a system keychain. Remove any temporary
import file after use. See [configuration](docs/configuration.md) for Windows
stdin examples and complete credentials/definitions for all four providers.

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
are read for each new remote connection; already-running requests may retain the
credential they started with.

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
  or mutate that directory or the installed runtime. No MCP tool changes policy,
  creates credentials, or registers projects.
- Private directories/files use `0700`/`0600` on POSIX. Windows uses a protected
  ACL for the current user and SYSTEM through built-in Windows PowerShell;
  insecure ownership/permissions, symlinks, and hardlinked private files fail.
- `allowExec` is a separate explicit opt-in. Programs run with OS-user authority,
  inherit the environment, and are **not confined by file-tool roots**. They can
  read credentials or change configuration when OS permissions allow it.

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
host-dependent. The inherited vendor backend, telemetry, UI, automatic browser
downloads, and unrelated skills were removed; see
[architecture](docs/architecture.md) and [migration](docs/migration.md).

## Develop and verify

```bash
npm ci --ignore-scripts
npm run check
npm run pack:release
```

`make help` lists the same steps as Makefile targets (`make setup`, `make check`,
`make release`, `make doctor`, and others); see [releasing](docs/releasing.md#maintenance-targets).

The check runs strict TypeScript, file/process/MCP and sync tests, deterministic
provider tests, real loopback FTP/FTPS and SFTP transfers, S3 SDK endpoint isolation,
standalone bundle relocation, manifest checks, and reproducible bundle comparison.
The release uses one bundled JavaScript artifact with pinned
SDK/provider libraries and generated third-party notices. Optional SSH native
accelerators are omitted in favor of upstream JavaScript fallbacks.

**Track `dist/remote.mjs` and `dist/THIRD_PARTY_LICENSES.txt` in Git.** Marketplace
installation must not require npm lifecycle scripts, a compiler, or native build
tools. `pack:release` creates `artifacts/remote-mcp-1.0.0.zip` and its SHA-256
checksum from an allowlist that excludes credentials, state, caches, and dependencies.

CI is configured for Node 22/24 on Linux, macOS, and Windows, plus the exact
minimum Node 22.12.0 on Linux. Live provider accounts and Windows/macOS execution
were not exercised in this workspace. Configuring CI
does not establish that its jobs have run. [Verification](docs/verification.md)
records actual evidence; [release steps](docs/releasing.md) describe the remaining
publication and deployment checks.

## Documentation

- [Configuration, credential examples, and setup](docs/configuration.md)
- [Synchronization and daily workflows](docs/sync.md)
- [Architecture](docs/architecture.md)
- [Tool contracts](docs/tools.md)
- [Security boundary](SECURITY.md)
- [Migration](docs/migration.md)
- [Verification](docs/verification.md)
- [Release procedure](docs/releasing.md)

## License

MIT. See [LICENSE](LICENSE), [NOTICE](NOTICE), and
[bundled dependency licenses](dist/THIRD_PARTY_LICENSES.txt).
