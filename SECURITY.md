# Security boundary

Remote MCP 1.0.0 is a local stdio MCP server with outbound FTP/FTPS, SFTP,
S3-compatible, and GitHub adapters. It does not listen on a public network port,
authenticate web users, or provide a hosted remote-computer service.

## Operator authority

The operator controls `~/.devsolux/remote/config.json`, named projects/remotes,
and separate credentials. Missing configuration grants no roots or remote access.
Malformed, unknown, unsafe, or out-of-range configuration fails startup. Cwd does
not grant authority. Project definitions add their canonical local directories
to approved roots because explicitly registering a project is an operator action.

Local writes and process execution are independent opt-ins. Push requires the
selected project's `allowPush`; pull requires global `allowWrite` and project
`allowPull`. The policy is immutable for a running server. MCP tools can inspect
policy but cannot register projects, change permissions, or set/read credentials.
Tool annotations are advisory; services enforce permissions independently.

The entire private data directory is denied to file-tool reads and mutations.
The installed runtime is protected against mutation. Projects may not contain
or be inside private storage. An explicitly chosen config path makes its parent
the private storage directory; it should be dedicated to Remote MCP.

## Credentials and private storage

`credentials.json` is a **plaintext local secret store**. It is not encrypted,
not a password manager, and not integrated with a system keychain. Configuration
stores only named references. `credential set` takes bounded JSON through stdin,
never through arguments or MCP. Listing/administrative responses contain names
and types, not values. Provider errors do not echo request credentials or raw
server diagnostics.

On POSIX, directories/files are created with modes `0700`/`0600` and must belong
to the current user with no group/other permissions. On Windows, built-in Windows
PowerShell 5.1 uses native ACL APIs: private directories must have protected ACLs
owned by the current user and allow FullControl only to that user and SYSTEM.
New files receive explicit private ACLs. A file may inherit only those same two
identities from its separately verified private parent, allowing ordinary atomic
editor saves. `chmod` is not treated as Windows confidentiality protection.

Existing unsafe permissions are rejected, not silently broadened or repaired.
Private paths reject symlink/junction ancestry, Windows reparse points, and
multiply hardlinked files. Bounded reads check file identity; updates use an
exclusive temporary file, fsync, and atomic replacement. Private locks serialize
read-modify-write operations. A crash may leave a lock or temporary file.

OS permissions cannot hide secrets from the same user, administrators/SYSTEM,
malware, authorized backups, or an enabled process tool. Use a dedicated OS
account and provider-scoped credentials where appropriate. Import files supplied
by the operator also need protection and should not be retained unnecessarily.
Windows/macOS execution and native ACL behavior were not exercised in this Linux
workspace; see [verification](docs/verification.md).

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
`.claude/hooks/`, and `.codex/config.toml`, compared case-insensitively after Unicode
normalization. Other project files remain writable and can still run code when a
developer runs the project's own scripts, builds, tests, or editor tasks.

Synchronization additionally rejects local symlinks, multiple hard links, special
files, unsafe remote paths, common Windows-reserved names, case/NFC collisions,
and file/parent-directory conflicts. Binary file bytes are preserved; previews
remain UTF-8 only. Mandatory exclusions cover `.git`, `node_modules`, `.devsolux`,
`.env`, `.env.*`, and application temporary files, plus common credential files
(`.npmrc`, `.netrc`, `_netrc`, `.git-credentials`, SSH private keys, `*.pem`,
`*.key`, `*.ppk`, `.aws/`, and `.ssh/`), at any depth and including case variants.
They are never pushed, pulled, listed, or previewed, even if an ignore file negates
them. This is a backstop for common names, not secret scanning: a credential in
another file name still syncs unless an exclusion covers it.
Other exclusions come from the local root `.gitignore`, root `.remoteignore`, and
operator project patterns. Nested `.gitignore` files are not parsed.

Plans are read-only previews, valid for ten minutes in one server session and
single-use on apply. Apply rechecks local/remote snapshots, rules, and baseline;
changed state requires a new plan. Conflicts block application by default.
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
- **SFTP:** explicit SHA-256 host-key pin; exactly one password or key authentication
  mode, with no automatic SSH-agent/key-file fallback. Existing-file replacement
  requires the server's POSIX-rename extension. Metadata/path checks are enforced.
- **S3:** explicit stored credentials, scoped endpoint/prefix, conditional reads and
  object writes. Endpoint overrides from `AWS_ENDPOINT_URL`, `AWS_ENDPOINT_URL_S3`,
  and shared AWS configuration are ignored; a custom endpoint must be declared in
  the Remote MCP definition and pass its HTTPS policy. There is no ambient AWS
  credential fallback or unconditional write fallback when a compatible service
  rejects preconditions.
- **GitHub:** explicit repository/branch/token and HTTPS API origin by default.
  Redirects are refused. Push builds one commit, checks the head again, and updates
  the branch without force. The API has no exact expected-old-head compare-and-swap;
  a concurrent force-rewind remains a race. Disable force pushes where possible.
  Existing executable modes are preserved; symlinks/submodules are unsupported.

HTTP endpoints require explicit `allowInsecure` for S3/GitHub. URLs may not contain
credentials, queries, or fragments. Configured endpoints are operator-authorized
network targets; this application is not a general network sandbox.

FTP/SFTP and local replacement are not atomic compare-and-swap operations. S3
writes are conditional per object but not atomic as a batch. GitHub publishes a
single branch tree atomically, with the concurrency limitation above. Failed or
cancelled work can leave completed writes or an uncertain in-flight outcome.
Progress is reported and nothing is rolled back automatically. Inspect status
before retrying; a failed request is not proof that no change occurred.

## Process execution

`allowExec` lets programs run with the OS user's ordinary authority and inherited
environment. Only the initial cwd is checked against roots. Programs can access
files outside roots, read credentials, contact networks, invoke interpreters,
and alter config if OS permissions permit. `allowWrite: false` does not make an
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
No provider account or live deployment was used during this workspace's tests.

Use the repository's private vulnerability reporting feature if enabled. Otherwise
ask the maintainer for a private channel before sending sensitive exploit details.
Do not put credentials or production content in public issues. This project does
not invent an unverified security contact address.
