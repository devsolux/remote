# Configuration and credentials

Remote MCP keeps operator-owned data under
`path.join(os.homedir(), '.devsolux', 'remote')` on all supported OS families.

| Purpose | Default location |
| --- | --- |
| Policy, named remotes, named projects | `~/.devsolux/remote/config.json` |
| Encrypted credential vault (its key is held by the OS credential store) | `~/.devsolux/remote/credentials.vault.json` |
| Windows only: the vault key, protected by DPAPI for the current user | `~/.devsolux/remote/vault.key.dpapi.json` |
| Successful sync baseline | `~/.devsolux/remote/state/<project>/baseline.json` |

No file in this directory contains a plaintext secret.

On Windows, `~` means the OS user's home, typically `%USERPROFILE%`. JSON paths
can use forward slashes, for example `C:/Users/Alice/projects/website`.

## Initialize and choose a home

From the extracted release directory:

```bash
node plugin/dist/remote.mjs init
node plugin/dist/remote.mjs --check-config
```

`init` creates private storage and this configuration, without creating credentials:

```json
{
  "roots": [],
  "allowWrite": false,
  "allowExec": false,
  "remotes": {},
  "projects": {}
}
```

Use `init --allow-write` when creating a new policy that permits local edits and
pulls. Initialization is idempotent: existing policy is validated, not overwritten
or elevated. Existing policy changes require a deliberate operator edit.

Directory selection is independent of cwd:

1. `--config ABSOLUTE_FILE` takes precedence over `REMOTE_MCP_CONFIG`.
2. An explicit config file uses its parent as the private data directory.
3. `REMOTE_MCP_HOME` can select an absolute private directory, with `config.json`
   inside it by default. If an explicit config is also supplied, it must be directly
   inside that same directory.
4. Otherwise use `~/.devsolux/remote`.

`credentials.vault.json`, `vault.key.dpapi.json`, `state`, and
`.profile.lock` are reserved and cannot be explicit configuration filenames. Do not put the config in a normal project directory:
its parent becomes private application storage and must meet the requirements below.
Project roots cannot contain or be inside that directory.

Global CLI options precede the command:

```bash
node plugin/dist/remote.mjs --config /absolute/private/policy.json init --allow-write
node plugin/dist/remote.mjs --config /absolute/private/policy.json project list
```

A missing default config starts MCP with no file or remote access. A missing explicit
config fails startup; `init` can create it. Malformed or unsafe existing files fail.

## Complete configuration example

This file contains connection coordinates and credential names, never secrets:

```json
{
  "roots": [],
  "allowWrite": true,
  "allowExec": false,
  "maxFileBytes": 1048576,
  "maxOutputBytes": 65536,
  "maxSyncFiles": 2000,
  "maxSyncBytes": 67108864,
  "remoteTimeoutMs": 60000,
  "remotes": {
    "website-origin": {
      "type": "github",
      "owner": "YOUR_ACCOUNT",
      "repo": "YOUR_REPOSITORY",
      "branch": "main"
    },
    "assets-origin": {
      "type": "s3",
      "bucket": "example-assets",
      "region": "us-east-1",
      "prefix": "public",
      "credential": "assets-key"
    }
  },
  "projects": {
    "website": {
      "localPath": "/absolute/path/to/website",
      "remote": "website-origin",
      "allowPull": true,
      "allowPush": true,
      "exclude": ["dist/", "coverage/", "*.tmp"]
    },
    "assets": {
      "localPath": "/absolute/path/to/assets",
      "remote": "assets-origin",
      "allowPull": true,
      "allowPush": false
    }
  }
}
```

Every `localPath` must already exist as a directory. Startup canonicalizes it and
adds it to approved roots once, including when it also appears in `roots`.
Each project references an existing remote. Up to 128 projects and 128 remotes
are accepted, subject to the 64 KiB configuration-file limit.

Names contain 1–64 ASCII letters, digits, underscores, or hyphens, starting with
a letter or digit. JavaScript prototype names and Windows device names are
reserved. There is no global active project.

### Permissions

| Capability | Required configuration |
| --- | --- |
| Local reads | Approved root and outside private storage |
| Local mutations | Approved path plus `allowWrite: true`; private storage/runtime remain protected |
| Remote list, text preview, status | Configured project/remote and its configured authentication |
| Push preview/apply | Project `allowPush: true` |
| Pull preview/apply | Global `allowWrite: true` and project `allowPull` is not `false` |
| Process tools | Global `allowExec: true`, plus approved initial cwd |

`allowPull` defaults to true; `allowPush` defaults to false. Directional previews
require the same permissions as applying that direction. Read-only projects can
still use status and remote reads. `allowWrite` does not grant push or constrain
an execution-enabled program's ordinary OS authority.

Policy, remote, and project changes require restarting the host's MCP server.
Each CLI invocation reads a new policy. Credentials are decrypted for each new
provider connection and not cached; in-flight requests may retain their previous
credential. Changing a project/remote definition resets comparison against its
prior baseline. Changing only how a remote authenticates (credential name, SFTP
`auth`, GitHub `transport`, `awsProfile`) keeps the baseline, but an unapplied plan
from before the change is refused: plans bind to the authenticated identity.

## Operator commands

```bash
node plugin/dist/remote.mjs remote add website-origin < github-remote.json
node plugin/dist/remote.mjs project add website --local /absolute/path/to/website --remote website-origin --allow-push
node plugin/dist/remote.mjs remote list
node plugin/dist/remote.mjs project list
node plugin/dist/remote.mjs credential list
node plugin/dist/remote.mjs doctor
```

`remote add` reads one nonsecret definition object from stdin. `project add` takes
an existing absolute directory, remote name, and optional push grant; it sets
`allowPull: true`. Add commands reject duplicate names. Edit `config.json`
deliberately to change existing definitions, exclusions, or permissions.

`credential set NAME` creates or replaces a named credential from stdin and stores
it encrypted (see [secure credential storage](#secure-credential-storage)); the
result says whether it replaced an existing entry. `credential remove NAME` removes
it even when configuration references it; future connections fail until a matching
credential is restored. `credential list` returns names, types, update times and the
storage state, never values. `doctor` reports nonsecret diagnostics: runtime,
configuration, credential-store availability, GitHub CLI version and login state,
SSH agent availability and per-remote prerequisites (including the GitHub deploy
mode and SFTP key file state). No MCP tool exposes these operations.

## Secure credential storage

Remote MCP never writes a secret to disk in plaintext and never falls back to
plaintext when the OS store is missing or locked.

| Platform | Where the vault key lives | Requirements |
| --- | --- | --- |
| macOS | Login keychain item, service `devsolux.remote`, account `vault-key/<home id>` | `/usr/bin/security` (built in); an unlocked login keychain |
| Windows | `vault.key.dpapi.json`: the key encrypted with DPAPI `CurrentUser` scope and per-home entropy | Built-in Windows PowerShell 5.1 |
| Linux and BSD | Secret Service item with attributes `service=devsolux.remote`, `account=vault-key/<home id>` (GNOME Keyring, KDE Wallet with its Secret Service interface, KeePassXC) | `secret-tool` (Debian/Ubuntu `libsecret-tools`, Fedora/Arch `libsecret`), a D-Bus session and an unlocked collection |

How it works:

- Each Remote MCP home has a random identifier and one random 256-bit vault key.
  The key is the only value kept in the OS store, so OS entry-size limits (Windows
  Credential Manager's 2,560 bytes, the macOS `security` tool's line limit) never
  constrain SSH private keys or other large credentials.
- `credentials.vault.json` holds each credential encrypted with AES-256-GCM from
  Node's built-in crypto, a fresh nonce per write, and the home identifier,
  credential name and type as authenticated data. Swapped, edited or foreign entries
  fail authentication instead of decrypting. Names, types and update times are
  readable without the key, so listing never touches the OS store.
- Different homes (`REMOTE_MCP_HOME`, `--config`) use different identifiers and keys
  and cannot read each other's vaults. A vault records which OS backend protects it
  and is never opened by another one.
- The key is passed to OS helpers on stdin, never in command arguments, and helpers
  run with a minimal environment. Credentials are decrypted only when a connection
  needs them and are not cached.

No native module, compiled helper or download is involved: the backends are tools
that ship with the OS (or the distribution's libsecret package). The OS protects the
key against other users, offline disk access and (on macOS and Linux) a locked
session. It does not protect against programs running as the same OS user, which
can ask the same OS store for the key; see [SECURITY.md](../SECURITY.md).

When the store is unavailable (headless Linux without a Secret Service, a locked
keychain, a missing `secret-tool`), commands that need a credential fail with an
actionable error and `doctor` reports the state. Remotes that need no stored secret
keep working: SFTP with an SSH agent or a `privateKeyPath` key file, S3 with an AWS profile,
GitHub through GitHub CLI's own login, and all local-only tools. On a headless
Linux machine, prefer those methods or start a Secret Service provider (for example
`gnome-keyring-daemon --unlock` inside a D-Bus session) for the operator account.

Recovery: deleting the OS item (or `vault.key.dpapi.json`, or moving the home to
another machine or user) makes the vault unreadable by design. `credential list`
still shows what existed; move `credentials.vault.json` aside, then add each
credential again with `credential set`. Back up provider credentials in your
password manager, not by copying the vault.

## Provider and credential examples

Keep each nonsecret remote definition separate from its private credential object.
Replace the example hosts, accounts, paths, secrets, and SFTP fingerprint before
connecting. Import credentials through a password-manager pipe or a private UTF-8
file. In POSIX shells:

```bash
node plugin/dist/remote.mjs credential set NAME < /private/path/credential.json
```

On Windows, `cmd.exe` supports equivalent redirection, including from PowerShell:

```powershell
cmd /d /c "node dist\remote.mjs credential set NAME < C:\Private\credential.json"
```

Quote actual paths that contain spaces. PowerShell 7 also supports a UTF-8 text pipe:

```powershell
Get-Content -Raw -Encoding utf8 C:\Private\credential.json | node plugin/dist/remote.mjs credential set NAME
```

Remove temporary imports after use. Do not put real secrets in command arguments,
shell literals stored in history, chat prompts, or source control. Interactive TTY
input is refused to avoid echoing a secret. Credential stdin is bounded to 256 KiB;
remote-definition stdin to 64 KiB. Errors do not repeat submitted values.

### FTP with explicit TLS (FTPS)

Definition for `remote add hosting`:

```json
{
  "type": "ftp",
  "host": "ftp.example.com",
  "port": 21,
  "root": "/public_html",
  "secure": true,
  "credential": "hosting-login"
}
```

Credential for `credential set hosting-login`:

```json
{
  "type": "ftp",
  "username": "deployment-user",
  "password": "REPLACE_WITH_PASSWORD"
}
```

Omitting `secure` enables explicit TLS. Certificates are verified and TLS 1.2 or
later is required. For implicit TLS, use `"secure": "implicit"` and the server's
port, commonly 990. Plain FTP requires both `"secure": false` and
`"allowInsecure": true`; it exposes authentication and file traffic to the network.
There is no option to bypass certificate verification.

Roots are absolute POSIX paths. Restrict the server account itself to the intended
directory: FTP has no portable realpath/lstat equivalent, so directory isolation
depends on trustworthy listing/PWD behavior and server-side permissions.

### SFTP

SFTP uses [node-ssh](https://node-ssh.com/) (with the pure-JavaScript `ssh2`
protocol stack it builds on) and authenticates with exactly one explicit method,
chosen by `auth`; the server is never offered another method, so a failure cannot
silently switch identity:

| `auth` | Identity | Extra fields |
| --- | --- | --- |
| `credential` (default) | Password, or private key and optional passphrase, from the encrypted vault | `credential` |
| `agent` | Keys held by an SSH agent; Remote MCP never sees them | `username`, optional `agentSocket` |
| `privateKeyPath` | An unencrypted private key file that you already manage (for example in `~/.ssh`) | `username`, `privateKeyPath` |

Definition for `remote add staging` with a saved credential:

```json
{
  "type": "sftp",
  "host": "sftp.example.com",
  "port": 22,
  "root": "/srv/staging",
  "hostKeySha256": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "credential": "staging-ssh"
}
```

The all-zero digest above demonstrates the format; it is **not your server's key**.
Obtain the actual fingerprint through a trusted administrator or another authenticated
source (for example `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the
server). The accepted format is `SHA256:` plus canonical Base64 for 32 bytes,
with an optional trailing `=`. There is no accept-any-host-key mode.

Choose exactly one credential method. Password:

```json
{
  "type": "sftp",
  "username": "deployment-user",
  "password": "REPLACE_WITH_PASSWORD"
}
```

Or actual PEM/OpenSSH private-key contents:

```json
{
  "type": "sftp",
  "username": "deployment-user",
  "privateKey": "-----BEGIN OPENSSH PRIVATE KEY-----\nREPLACE_WITH_ACTUAL_KEY_CONTENTS\n-----END OPENSSH PRIVATE KEY-----",
  "passphrase": "REPLACE_WITH_KEY_PASSPHRASE"
}
```

Omit `passphrase` for an unencrypted key. The key is checked when connecting; an
encrypted key with a missing or wrong passphrase fails before any network traffic.

Using an SSH agent (recommended when keys already live in `ssh-agent`, the macOS
keychain-backed agent, 1Password, the Windows OpenSSH Authentication Agent or
PuTTY's Pageant):

```json
{
  "type": "sftp",
  "host": "sftp.example.com",
  "root": "/srv/staging",
  "hostKeySha256": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "auth": "agent",
  "username": "deployment-user"
}
```

The agent is found through `SSH_AUTH_SOCK` on macOS, Linux and BSD, and through the
`\\.\pipe\openssh-ssh-agent` named pipe on Windows. Desktop MCP hosts often do
not inherit `SSH_AUTH_SOCK`; set `agentSocket` to the absolute socket path, a
Windows named pipe, or `"pageant"` (Windows only) when needed. On POSIX the socket
must belong to the current user. Agent forwarding is never requested.

Using a key file you already manage:

```json
{
  "type": "sftp",
  "host": "sftp.example.com",
  "root": "/srv/staging",
  "hostKeySha256": "SHA256:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  "auth": "privateKeyPath",
  "username": "deployment-user",
  "privateKeyPath": "~/.ssh/deploy_ed25519"
}
```

`privateKeyPath` accepts the same forms on every OS:

| Form | macOS / Linux / BSD | Windows |
| --- | --- | --- |
| Home-relative | `~/.ssh/id_ed25519` | `~/.ssh/id_ed25519` or `~\\.ssh\\id_ed25519` |
| Absolute | `/Users/you/.ssh/id_ed25519`, `/home/you/.ssh/id_ed25519` | `C:/Users/you/.ssh/id_ed25519` or `C:\\Users\\you\\.ssh\\id_ed25519` |

Name the private key, not its public half: `ssh-keygen` writes the private key
without an extension and the public key beside it as `NAME.pub`, which belongs in
the server's `authorized_keys`. A path ending in `.pub` is refused when the remote
is added, and a file that holds a public key is refused before connecting.

`~` is the current OS user's home directory (`%USERPROFILE%` on Windows), as
OpenSSH uses it; the path is kept as written in `config.json`, so the same
definition works for the same user on another machine. Relative paths, `~user`,
and Windows network (UNC) paths are refused.

The file must be a regular, singly linked file (no symbolic link) of at most 64 KiB.
On macOS, Linux and BSD it must be owned by the current user and inaccessible to
group and others (`chmod 600 ~/.ssh/id_ed25519`). On Windows it must be owned by the
current user, SYSTEM or Administrators, and grant access to no one else, which is
what OpenSSH for Windows requires (fix with `icacls KEYFILE /inheritance:r /grant:r
"%USERNAME%:R"`). Encrypted key files are refused: add them to an agent with
`ssh-add` and use `auth: "agent"` instead, so no passphrase is stored. Remote MCP
reads the file itself (it does not use node-ssh's own `privateKeyPath` loader, which
follows links and checks no permissions), opens it without following links, passes
the bytes to the SSH client and zeroes them after the handshake. The file is added
to the paths MCP file tools cannot read.

Remote MCP never generates, uploads or changes keys, never accepts an unknown host
key and never falls back from one method to another. Replacing existing files requires the server's
`posix-rename@openssh.com` extension. Unsupported overwrites fail instead of falling
back to delete/reupload; creation can work without that extension.

### Amazon S3 and compatible storage

Definition for `remote add assets-origin`:

```json
{
  "type": "s3",
  "bucket": "example-assets",
  "region": "us-east-1",
  "prefix": "public",
  "credential": "assets-key"
}
```

Credential for `credential set assets-key`:

```json
{
  "type": "s3",
  "accessKeyId": "REPLACE_WITH_ACCESS_KEY_ID",
  "secretAccessKey": "REPLACE_WITH_SECRET_ACCESS_KEY"
}
```

Add `sessionToken` for temporary credentials, and optionally `expiration` (an ISO
8601 time with a time zone); expired credentials are refused before any request.

On AWS itself you can reuse an existing AWS CLI profile instead of copying keys:

```json
{
  "type": "s3",
  "bucket": "example-assets",
  "region": "us-east-1",
  "awsProfile": "deploy"
}
```

`awsProfile` and `credential` are mutually exclusive. The named profile is resolved
from the shared AWS files (`~/.aws/credentials`, `~/.aws/config`, or the files named
by `AWS_SHARED_CREDENTIALS_FILE`/`AWS_CONFIG_FILE`), including SSO, role assumption
and `credential_process` entries that profile defines. Profile credentials are sent
only to AWS-operated HTTPS endpoints (`*.amazonaws.com`, `*.amazonaws.com.cn`); a
custom S3-compatible endpoint requires a saved credential. There is no fallback to
environment keys, instance metadata or an unnamed default chain. For compatible
storage, supply its endpoint/addressing options:

```json
{
  "type": "s3",
  "bucket": "example-assets",
  "region": "auto",
  "prefix": "public",
  "endpoint": "https://objects.example.com",
  "forcePathStyle": true,
  "credential": "assets-key"
}
```

Endpoints require HTTPS unless `allowInsecure: true` explicitly permits HTTP.
URL credentials, query strings, and fragments are forbidden. Scope provider
permissions to the intended bucket/prefix for listing/reading and, when needed,
object writes. The application does not require delete permission.

`AWS_ENDPOINT_URL`, `AWS_ENDPOINT_URL_S3`, and endpoint settings in shared AWS
profiles are ignored. Declare a custom endpoint in this Remote MCP definition;
ambient AWS configuration cannot replace the destination or bypass its HTTPS
requirement. An omitted endpoint uses the SDK's AWS endpoint for the declared
bucket and region.

Compatible services must honor conditional reads/writes (`If-Match` and
`If-None-Match` as applicable). Rejected preconditions never cause an unconditional
overwrite fallback. Prefixes are relative POSIX paths; omit the field or use an
empty string for the bucket root.

### GitHub

GitHub remotes use [GitHub CLI](https://cli.github.com/) (`gh`) whenever it is
installed, and the built-in HTTP API client only when `gh` is not installed. Both
use the same Git database API calls and give the same synchronization guarantees.

Definition for `remote add website-origin`, using `gh`'s own login:

```json
{
  "type": "github",
  "owner": "YOUR_ACCOUNT",
  "repo": "YOUR_REPOSITORY",
  "branch": "main",
  "prefix": "website"
}
```

Log in once as the operator (Remote MCP never logs in, switches accounts, or
changes `gh` or Git configuration):

```bash
gh auth login --hostname github.com
gh auth status --hostname github.com
```

How the transport is chosen, each time a GitHub remote connects:

| Situation | Result |
| --- | --- |
| `gh` installed and logged in for the host | `gh api` with `gh`'s active account |
| `gh` installed and `credential` configured | `gh api` with that token, passed only to the `gh` child process as `GH_TOKEN` (`GH_ENTERPRISE_TOKEN` for Enterprise Server) |
| `gh` not installed, `credential` configured | Built-in HTTP API with that token |
| `gh` not installed, no `credential` | Error explaining how to install `gh` or add a token |
| `gh` installed but not logged in | Error: run `gh auth login --hostname HOST` |
| `gh` installed but older than 2.40.0, broken, or in an unsafe location | Error; no switch to the HTTP API |

`gh` is looked up at runtime in absolute `PATH` entries and in standard install
locations (Homebrew, `/usr/bin`, `/snap/bin`, `%ProgramFiles%\GitHub CLI`, WinGet,
Scoop, Chocolatey), because desktop MCP hosts often start servers with a reduced
`PATH`. Relative `PATH` entries are ignored. Remote MCP resolves links and runs the
resolved program. It never runs a `gh` inside an approved root, project or the
Remote MCP home, or one that another user could replace: on macOS, Linux and BSD
the file and every directory above it must belong to root or you and not be
writable by others (sticky directories such as `/tmp` excepted; group write only for
root's group, your own primary group or macOS `admin`, as Homebrew uses). On Windows
it must be under Program Files, the Windows directory, `%LOCALAPPDATA%`, your user
profile or Chocolatey. A `gh` that is present but cannot run (a dangling link, a
directory, a missing execute bit) is an error, never a reason to use the HTTP API.
To pin one executable, set the top-level `"githubCliPath": "/absolute/path/to/gh"`;
a wrong pinned path is an error, not a fallback.

`gh` runs without a shell, with fixed arguments, request bodies on stdin, prompts,
pagers, colors and update checks disabled, and a constructed environment: inherited
`GH_TOKEN`, `GITHUB_TOKEN`, `GH_HOST`, `GH_DEBUG` and similar variables never reach
it, so the identity is the one you configured. It is internal to the GitHub adapter
and independent of `allowExec`. GitHub CLI keeps its own login in the OS credential
store when available, or otherwise in its configuration file; see `gh help
environment` and `gh auth login --help`.

Set `"transport": "api"` to always use the HTTP client (a `credential` is then
required) or `"transport": "cli"` to require `gh`. The default is `"auto"`.

Credential for `credential set github-main`, needed for the HTTP API or to make
`gh` use a specific token:

```json
{
  "type": "github",
  "token": "REPLACE_WITH_GITHUB_TOKEN"
}
```

Omit `prefix` for the repository root. The repository/branch must already exist;
this tool does not initialize empty repositories or create branches. For Enterprise,
`apiUrl` selects the API base: `https://github.example.com/api/v3` for GitHub
Enterprise Server (used through `gh --hostname github.example.com`) or
`https://api.TENANT.ghe.com` for GHE.com. Endpoints `gh` cannot address (a custom
port, another path) use the HTTP API and require a credential. Redirects are
refused and credentials never enter a URL or a command argument.

Fine-grained tokens need repository Contents read permission for reading and
write permission for Git database writes and release assets. Repository, branch
and tag rules still apply.

#### GitHub branch and release deployers

`deploy` chooses what a push publishes. Both deployers use the same transports
(`gh` or the HTTP API), authentication, identity checks and preview-first sync.

| | `"deploy": "branch"` (default) | `"deploy": "release"` |
| --- | --- | --- |
| Target | An existing branch (`branch`, optional `prefix`) | The release for `tag` |
| One push | One commit with the Git database API, branch moved with `force: false` | One asset upload per changed file |
| Atomic batch | Yes | No; each asset is replaced separately |
| File names | Any safe path | Plain names only: letters, digits, `.`, `_`, `-`, no folders |
| Creates | Nothing (no branches, no repositories) | The release only with `"createRelease": true` |
| Never | Force-pushes, creates branches, deletes files | Deletes releases, moves tags, deletes assets the plan did not replace |

Branch deployer: push creates a single commit and updates the existing branch with
`force: false`; it does not run local Git or create a pull request. See
[sync behavior](sync.md) for the force-rewind concurrency limitation. Disable force
pushes on the target branch when possible.

Release deployer, for example publishing the build output folder as the assets of
`v1.2.0`:

```json
{
  "type": "github",
  "deploy": "release",
  "owner": "YOUR_ACCOUNT",
  "repo": "YOUR_REPOSITORY",
  "tag": "v1.2.0",
  "createRelease": true,
  "target": "main",
  "releaseName": "Version 1.2.0",
  "draft": true,
  "prerelease": false
}
```

- `tag` (required) names the release: letters, digits, `.`, `_`, `-`, `+` and `/`,
  following Git's tag rules. The published release with that tag is used, otherwise
  the one draft release with that tag name (among the newest 1,000 releases). Two
  drafts with the same tag are refused as ambiguous.
- Without `createRelease`, a missing release is an error that says how to create it
  (`gh release create v1.2.0 --draft`). With `"createRelease": true`, the first push
  creates it: as a draft unless `"draft": false`, with the sync message as release
  notes, the title `releaseName` (default: the tag) and, if the tag does not exist
  yet, the tag at `target` (a branch or commit SHA; default: the repository's default
  branch). `target`, `releaseName`, `draft` and `prerelease` are accepted only with
  `createRelease`. Publishing a draft is left to you, because it notifies watchers
  and triggers release workflows.
- Point the project at the folder that holds the assets, or `exclude` everything
  else. A push preview refuses nested or unusual names instead of letting GitHub
  rename them.
- New assets are uploaded create-only: if someone else adds an asset with the same
  name first, GitHub refuses the upload and the push reports a conflict. A changed
  asset is uploaded under a temporary name `remote-mcp-upload-<random>.tmp`, the
  previewed asset is checked again and deleted, and the upload is renamed into
  place; if that last step fails, the error names the temporary asset, which keeps
  the new content. The re-check is not a compare-and-swap. Repositories with
  [immutable releases](https://docs.github.com/repositories/releasing-projects-on-github/about-releases)
  accept uploads only while the release is a draft.
- Pull downloads each asset and checks its size and, when GitHub reports one, its
  SHA-256 digest. Downloads follow GitHub's redirect to its storage host without
  sending your login there.
- Uploads go to the upload address derived from the configured endpoint
  (`uploads.github.com`, `uploads.TENANT.ghe.com`, or `/api/uploads/` on GitHub
  Enterprise Server), never to an address taken from a response. Other API
  endpoints cannot be release remotes.

## Limits and environment overrides

Unknown config fields and unknown `REMOTE_MCP_*` names fail startup. Scalar env
values override file values only after the complete file passes validation.
Hosts may sanitize env; the private file is the stable setup mechanism.

| JSON field | Environment variable | Default | Accepted values |
| --- | --- | --- | --- |
| `roots` | `REMOTE_MCP_ROOTS` | `[]` | 0–16 existing absolute directories in the file; an explicitly set env JSON array must have 1–16 |
| `allowWrite` | `REMOTE_MCP_ALLOW_WRITE` | `false` | JSON boolean; env exactly `true` or `false` |
| `allowExec` | `REMOTE_MCP_ALLOW_EXEC` | `false` | JSON boolean; env exactly `true` or `false` |
| `maxFileBytes` | `REMOTE_MCP_MAX_FILE_BYTES` | 1,048,576 | 1,024–16,777,216 bytes |
| `maxOutputBytes` | `REMOTE_MCP_MAX_OUTPUT_BYTES` | 65,536 | 1,024–1,048,576 bytes |
| `maxProcesses` | `REMOTE_MCP_MAX_PROCESSES` | 8 | 1–32 active and separately retained completed sessions |
| `maxProcessRuntimeMs` | `REMOTE_MCP_MAX_PROCESS_RUNTIME_MS` | 300,000 | 1,000–3,600,000 ms |
| `maxSyncFiles` | `REMOTE_MCP_MAX_SYNC_FILES` | 2,000 | 1–100,000 |
| `maxSyncBytes` | `REMOTE_MCP_MAX_SYNC_BYTES` | 67,108,864 | 1,024–536,870,912 bytes per bounded snapshot/result |
| `remoteTimeoutMs` | `REMOTE_MCP_REMOTE_TIMEOUT_MS` | 60,000 | 1,000–600,000 ms for each complete status, preview or apply; exceeding it reports `IO_ERROR` |

`remotes`, `projects` and `githubCliPath` are file-only settings. Project `exclude` accepts up to
128 relative POSIX ignore patterns, each at most 4,096 characters without parent
traversal. Remote provider scan limits can be reached before excludes are applied;
use a narrower root/prefix for large stores. Search remains bounded to 10,000
examined entries and a cooperative 5-second deadline.

For local-only work, configure `roots` and write/exec flags; keep remotes/projects
empty. No credential store, GitHub CLI or network connection is required.

## Private storage and recovery

Private directories/files are created with POSIX mode `0700`/`0600`. Windows uses
a protected directory ACL owned by the current user with only that user and SYSTEM
allowed FullControl. New files receive explicit private ACLs. An editor's replacement
file may inherit only those same two identities from the separately verified parent;
foreign or broader access is rejected. When an elevated administrator saves it, the
file is owned by BUILTIN\Administrators, which is accepted. Windows does not rely on
`chmod` semantics. Built-in Windows PowerShell 5.1 must be available. One
PowerShell process answers all checks of a Remote MCP process: it starts on the
first check (about a second, longer on a busy machine), each later check takes
milliseconds, and it stops after 30 idle seconds. If it misbehaves, each check runs
in its own PowerShell process instead, which is slower; a check that gets no answer
within 30 seconds fails closed.

Existing unsafe permissions/ownership, symlink/junction ancestry, Windows reparse
points, and multiply hardlinked private files fail instead of being repaired
silently. The vault is encrypted under a key held by the OS store, so copies of
the directory (backups, synced folders, another user) do not reveal secrets. The
OS store does not separate programs of the same OS user: malware or explicitly
enabled process tools running as you can ask it for the key. Use a dedicated OS
identity and restricted provider credentials when that boundary matters.

Config is bounded to 64 KiB, the vault to 8 MiB and 128 credentials, and each
baseline to 16 MiB.
Updates use private temporary files, fsync, and atomic replacement. A crashed update
can leave `.profile.lock`; remove a stale lock only after establishing that no
corresponding update is running. A second operation waits for a busy lock for 5
seconds (30 on Windows, where a locked section is slow while the ACL checker
starts) before it reports a conflict. The lock records its process ID, and the conflict error says
whether that process is still running. Private JSON and stdin JSON may
start with a UTF-8 byte-order mark, as Windows PowerShell 5.1 writes. Malformed data fails closed; restore a trusted
backup or repair it through an operator-controlled workflow. Windows/macOS execution
and Windows ACL behavior still require release-platform verification; see
[verification](verification.md).

## Primary references

- [Microsoft ACL control](https://learn.microsoft.com/en-us/powershell/module/microsoft.powershell.security/set-acl?view=powershell-5.1)
- [basic-ftp](https://github.com/patrickjuchli/basic-ftp/blob/master/README.md)
- [ssh2 authentication and host verification](https://github.com/mscdex/ssh2/blob/master/README.md)
- [ssh2 SFTP extensions](https://github.com/mscdex/ssh2/blob/master/SFTP.md)
- [S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
- [AWS endpoint overrides and precedence](https://docs.aws.amazon.com/sdkref/latest/guide/feature-ss-endpoints.html)
- [GitHub refs and token permissions](https://docs.github.com/en/rest/git/refs)
- [gh api](https://cli.github.com/manual/gh_api), [gh auth status](https://cli.github.com/manual/gh_auth_status), [gh environment](https://cli.github.com/manual/gh_help_environment)
- [macOS security tool](https://ss64.com/mac/security.html), [Windows DPAPI ProtectedData](https://learn.microsoft.com/en-us/dotnet/api/system.security.cryptography.protecteddata), [freedesktop Secret Service](https://specifications.freedesktop.org/secret-service-spec/latest/)
- [AWS shared config and credentials files](https://docs.aws.amazon.com/sdkref/latest/guide/file-format.html)
