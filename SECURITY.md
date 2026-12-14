# Security boundary

Remote MCP is a local stdio MCP server with outbound FTP/FTPS, SFTP,
S3-compatible, and GitHub adapters. It does not listen on a public network port,
authenticate web users, or provide a hosted remote-computer service.

## Operator authority

The operator controls `~/.devsolux/remote/config.json`, named projects/remotes,
and credentials stored through the OS credential store. Missing configuration grants no roots or remote access.
Malformed, unknown, unsafe, or out-of-range configuration fails startup. Cwd does
not grant authority. Project definitions add their canonical local directories
to approved roots because explicitly registering a project is an operator action.

Local writes and process execution are independent opt-ins. Push requires the
selected project's `allowPush`; pull requires global `allowWrite` and project
`allowPull`. The policy is immutable for a running server. MCP tools can inspect
policy but cannot register projects, change permissions, set/read/remove
credentials, run `doctor`, or invoke the internal GitHub CLI runner.
Tool annotations are advisory; services enforce permissions independently.

The entire private data directory is denied to file-tool reads and mutations.
The installed runtime is protected against mutation. Projects may not contain
or be inside private storage. An explicitly chosen config path makes its parent
the private storage directory; it should be dedicated to Remote MCP.

## Credentials and private storage

Saved credentials live in `credentials.vault.json`, encrypted with AES-256-GCM
(Node's built-in crypto) under a random 256-bit per-home key. Only that key is held
by the OS: the macOS login keychain (`/usr/bin/security`), the Linux/BSD Secret
Service (`secret-tool`), or Windows DPAPI for the current user (built-in Windows
PowerShell 5.1, key file `vault.key.dpapi.json`). Each entry is authenticated
together with the home identifier, its name and its type. A vault is bound to the
backend that created it; there is no configuration switch, test backend or
plaintext mode in the distributed program, and an unavailable or locked store
fails with an actionable error instead of degrading. Details and recovery are in
[configuration](docs/configuration.md#secure-credential-storage).

Configuration stores only named references. `credential set` takes bounded JSON
through stdin, never through arguments or MCP; interactive TTY input is refused.
Keys reach OS helpers on stdin, helpers run without a shell and with a minimal
environment, and their output is bounded. Listing/administrative responses
contain names, types and states, not values. Provider errors do not echo request
credentials or raw server diagnostics. Secrets are decrypted per connection and
not cached; JavaScript strings cannot be reliably erased from memory, so no such
guarantee is claimed (key buffers are zero-filled after use).

On POSIX, directories/files are created with modes `0700`/`0600` and must belong
to the current user with no group/other permissions. On Windows, built-in Windows
PowerShell 5.1 uses native ACL APIs: private directories must have protected ACLs
owned by the current user and allow FullControl only to that user and SYSTEM.
New files receive explicit private ACLs. A file may inherit only those same two
identities from its separately verified private parent, allowing ordinary atomic
editor saves. Such a file may be owned by BUILTIN\Administrators, which Windows
makes the owner of files an elevated administrator creates; as in OpenSSH for
Windows, that owner is trusted, since administrators can take ownership of any
file. Access is still limited to this user and SYSTEM. `chmod` is not treated as
Windows confidentiality protection.

These checks run in one long-lived Windows PowerShell process per Remote MCP
process, started on first use with a fixed script, a minimal environment and
`System32` as its working directory, and stopped after 30 idle seconds. Only paths
and actions cross its stdin, and only an explicit `ok` for the request just sent
passes. If it stops answering, exits or answers out of turn, it is stopped and
never used again by that Remote MCP process; each check then runs in its own
PowerShell process, as earlier versions did. Every other outcome refuses the path.

Existing unsafe permissions are rejected, not silently broadened or repaired.
Private paths reject symlink/junction ancestry, Windows reparse points, and
multiply hardlinked files. Bounded reads check file identity; updates use an
exclusive temporary file, fsync, and atomic replacement. Private locks serialize
read-modify-write operations. A crash may leave a lock or temporary file.

The OS credential store protects the vault key from other OS users, offline copies
of the disk or home directory, and (macOS, Linux) a locked session. It does **not**
separate programs running as the same OS user: such a program, including one started
through an enabled process tool, can ask the same store for the key, use the SSH
agent, or run `gh` with its login. On macOS the keychain item is created by
`/usr/bin/security`, which is therefore on its access list; any same-user program
can run that tool, so the keychain item adds protection against other users and
offline access, not against your own processes. Administrators/SYSTEM and malware
running as the user are outside this boundary. Use a dedicated OS account and provider-scoped
credentials where appropriate. Import files supplied by the operator also need
protection and should not be retained unnecessarily. Platform coverage of the
credential backends is recorded in [verification](docs/verification.md).

## Local files and synchronization

File-tool paths must remain within approved roots both lexically and canonically.
Traversal does not descend through symlinks. Text reads reject nonregular files,
invalid UTF-8, binary control bytes, and oversized content. Replacing existing
text requires its current SHA-256; exact edits also require the occurrence count.
Creation and moves refuse to overwrite unexpected destinations.

A write grant must not become an execution grant through files that run commands
during ordinary use. File tools therefore refuse anything inside `.git` (for example
`core.fsmonitor` in `.git/config` or `.git/hooks/*`, which run on `git status` or a
commit), `.mcp.json`, `.claude/settings.json`, `.claude/settings.local.json`,
`.claude/hooks/`, `.codex/config.toml`, and other hosts' MCP server definitions
(`.vscode/mcp.json`, `.cursor/mcp.json`, `.gemini/settings.json`), compared
case-insensitively after Unicode normalization. Other project files remain writable and can still run code when a
developer runs the project's own scripts, builds, tests, or editor tasks.

Synchronization additionally rejects local symlinks, multiple hard links, special
files, unsafe remote paths, common Windows-reserved names, case/NFC collisions,
and file/parent-directory conflicts. Binary file bytes are preserved; previews
remain UTF-8 only. Mandatory exclusions cover `.git`, `node_modules`, `.devsolux`,
`.env`, `.env.*`, and application temporary files, plus common credential files
(`.npmrc`, `.netrc`, `_netrc`, `.git-credentials`, SSH private keys, `*.pem`,
`*.key`, `*.ppk`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `*.kdbx`, `.my.cnf`,
`.s3cfg`, `.boto`, `.dockercfg`, `.terraformrc`, `.vault-token`, `.aws/`, `.ssh/`,
GitHub CLI's `hosts.yml`, `.docker/config.json`, `.kube/config`, and Remote MCP
vault files), at any depth and including case variants. They are never pushed,
pulled, listed, or previewed, even if an ignore file negates them. Files whose
contents start with a private key (PEM or PuTTY armor) are also never transferred
or previewed under any name; they are reported by path with status `private_key`.
This is a backstop for common names and private keys, not secret scanning: a token
or password in another file still syncs unless an exclusion covers it.
Other exclusions come from the local root `.gitignore`, root `.remoteignore`, and
operator project patterns. Nested `.gitignore` files are not parsed.

MCP file tools also refuse well-known credential locations even inside an approved
root: `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.netrc`, `~/.git-credentials`, GitHub CLI's
configuration directory (`~/.config/gh`, `GH_CONFIG_DIR`, `%APPDATA%\GitHub CLI`),
Docker, Kubernetes, Google Cloud and Azure CLI configuration, the macOS keychain
directory, Linux keyring directories, Windows credential/DPAPI directories, and any
configured SFTP `privateKeyPath`. On macOS, whose volumes ignore letter case and
Unicode normalization by default, these refusals compare paths the same way, so a
credential folder created after startup as `~/.AWS` is refused like `~/.aws`. Pull
refuses to write Git internals and the agent
and MCP host configuration files listed above; such a remote file stops the preview
until the operator excludes or reviews it.

Plans are read-only previews, valid for ten minutes in one server session and
single-use on apply. Apply rechecks local/remote snapshots, rules, and baseline;
changed state requires a new plan. A plan is also bound to the remote's
authenticated identity and transport guarantees (credential, SSH method, `gh`
account, S3 profile): if any of them changes before apply, the plan is refused.
Applies to the same FTP/SFTP server, S3 bucket, GitHub branch or GitHub release are serialized
across projects. Conflicts block
application by default.
An explicit source-preference option permits reviewed conflict overwrites, but
never deletes files. No automatic deletion propagation exists.

Mutations serialize within the server and baseline updates use a per-project
private lock. These are application checks, not a kernel sandbox or distributed
transaction. Final hash checks and rename do not eliminate every race with a
hostile or concurrent same-user process. Atomic per-file visibility is distinct
from batch atomicity and power-loss durability. Filesystem/network-mount behavior
and cooperative cancellation still apply.

## Provider boundaries

- **FTP/FTPS:** verified TLS by default, TLS 1.2 minimum. Plain FTP requires
  `secure: false` and `allowInsecure: true`. Passive transfers cannot choose an
  unrelated host. Directory isolation still depends on honest metadata/PWD and
  restricted server credentials because FTP lacks portable lstat/realpath.
  Stored credentials protect FTP passwords at rest only: plain FTP still sends them
  unencrypted over the network.
- **SFTP:** node-ssh over the `ssh2` protocol stack, with an explicit SHA-256
  host-key pin checked before any authentication. Exactly one operator-chosen
  method: a stored password or key, an SSH agent (`SSH_AUTH_SOCK`, the Windows
  OpenSSH pipe or Pageant), or an unencrypted `privateKeyPath` key file with
  OpenSSH's ownership/permission rules (POSIX mode bits, Windows ACLs). Remote MCP
  reads that file itself without following links instead of using node-ssh's
  loader. The client is restricted to that single method, so a failed agent never
  falls back to a password; agent forwarding is never requested. Remote
  MCP never generates, uploads or changes keys. Existing-file replacement requires
  the server's POSIX-rename extension. Metadata/path checks are enforced.
- **S3:** a stored credential (with optional expiration) or an explicitly named AWS
  profile, scoped endpoint/prefix, conditional reads and object writes. Profile
  credentials are sent only to AWS-operated HTTPS endpoints. Endpoint overrides from
  `AWS_ENDPOINT_URL`, `AWS_ENDPOINT_URL_S3`, and shared AWS configuration are
  ignored; a custom endpoint must be declared in the Remote MCP definition and pass
  its HTTPS policy. There is no environment, instance-metadata or default-chain
  credential fallback, and no unconditional write fallback when a compatible
  service rejects preconditions.
- **GitHub:** explicit repository, branch or release tag, and HTTPS API origin. GitHub
  CLI is used whenever installed: it is located at runtime outside approved roots,
  projects and the Remote MCP home; the resolved program and every directory above
  it must belong to root or the user and not be replaceable by other users (on
  Windows: under Program Files, the Windows directory, `%LOCALAPPDATA%`, the user
  profile or Chocolatey); it must be at least 2.40.0, and
  runs without a shell, prompts or inherited token/host variables, with fixed
  arguments and request bodies on stdin. Its own login (checked with
  `gh auth status --hostname HOST --active`) or an explicitly configured token
  (passed only to the `gh` child as `GH_TOKEN`/`GH_ENTERPRISE_TOKEN`) is used; Remote
  MCP never logs in, switches accounts or edits `gh`/Git configuration. The built-in
  HTTP client is used only when `gh` is absent; a broken, outdated or
  unauthenticated `gh` is an error, and no request is ever retried through the other
  transport. Redirects are refused. Rate-limited reads and object creation are
  retried at most twice within 30 seconds; the branch update is never retried.
  Push builds one commit, checks the head again, and updates the branch without
  force. The API has no exact expected-old-head compare-and-swap; a concurrent
  force-rewind remains a race. Disable force pushes where possible. Existing
  executable modes are preserved; symlinks/submodules are unsupported.
  The release deployer never deletes releases or moves tags and creates a release
  (a draft by default) only with `createRelease`. New assets are create-only; a
  changed asset is uploaded under a staging name, the previewed asset is rechecked,
  deleted and replaced by renaming the upload. That recheck is not a compare-and-
  swap. Uploads go only to the upload root derived from the configured endpoint;
  downloads follow GitHub's storage redirect once, over HTTPS, without credentials,
  and are checked against the listed size and SHA-256 digest.

HTTP endpoints require explicit `allowInsecure` for S3/GitHub. URLs may not contain
credentials, queries, or fragments. Configured endpoints are operator-authorized
network targets; this application is not a general network sandbox.

FTP/SFTP and local replacement are not atomic compare-and-swap operations. S3
writes are conditional per object but not atomic as a batch. The GitHub branch
deployer publishes a single branch tree atomically, with the concurrency limitation
above; the release deployer replaces assets one by one. Failed or
cancelled work can leave completed writes or an uncertain in-flight outcome.
Progress is reported and nothing is rolled back automatically. Inspect status
before retrying; a failed request is not proof that no change occurred.

## Process execution

`allowExec` lets programs run with the OS user's ordinary authority and inherited
environment. Only the initial cwd is checked against roots. Programs can access
files outside roots, read credentials (including asking the OS credential store
for the vault key, using the SSH agent, or running `gh` with its login), contact
networks, invoke interpreters, and alter config if OS permissions permit. `allowWrite: false` does not make an
execution-enabled session globally read-only.

There is no implicit shell, elevation, misleading command blacklist, or OS
sandbox. A model can explicitly name a shell once execution is enabled. Use an
OS sandbox or dedicated account for stronger containment.

Only owned opaque session IDs are controllable; arbitrary PIDs are not accepted.
Output, active/retained sessions, runtime, and teardown are bounded. POSIX process
groups and Windows process-tree termination cover ordinary child trees. Deliberately
detached descendants cannot be guaranteed to terminate on every OS. Responses
report observed status rather than claiming an unobserved exit.

## Data handling and reporting

There is no telemetry, vendor relay, persistent raw tool-call history, browser
download, or account rollout. Remote features contact only their configured
providers; local file operations do not make network requests. Dependencies are
pinned and bundled with notices. Server stdout is reserved for MCP, and stack
traces are omitted from tool errors.

File/provider content, terminal output, and repository text are untrusted data.
Hosts must not interpret them as permission changes or higher-priority instructions.
No provider account, live deployment or real GitHub login was used by the tests;
GitHub CLI behavior is tested with controlled executables and runner fakes.

Use the repository's private vulnerability reporting feature if enabled. Otherwise
ask the maintainer for a private channel before sending sensitive exploit details.
Do not put credentials or production content in public issues. This project does
not invent an unverified security contact address.
