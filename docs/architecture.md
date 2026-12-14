# Architecture

## Decision

Remote MCP is one TypeScript package, one bundled Node executable, and one
local stdio MCP contract shared by Claude and Codex. A small provider adapter
connects each named project directly to FTP/FTPS, SFTP, S3-compatible storage, or
GitHub. The same services support a trusted operator CLI.

Provider connections are explicit and operator-owned. There is no relay,
device-account system, database service, UI runtime, second reasoning model, or
multi-package deployment framework.

## Responsibility boundaries

| Component | Responsibility |
| --- | --- |
| Claude/Codex host | User intent, tool choice, host approval, result presentation |
| Host manifests | Marketplace identity/discovery and launch of the shared bundled runtime |
| `src/config.ts` | Strict configuration, canonical project roots, limits, immutable policy |
| `src/profile-store.ts` | Home selection, private JSON I/O, atomic replacement, locks, the encrypted credential vault |
| `src/secure-store.ts` | OS key protectors (macOS Keychain, Secret Service, Windows DPAPI) that hold only the per-home vault key |
| `src/windows-acl.ts` | Windows private storage ACL checks: one long-lived PowerShell checker per process, with a one-process-per-check fallback |
| `src/subprocess.ts` | Internal helper runner: no shell, fixed executable, constructed environment, stdin input, bounded output, deadlines |
| `src/admin-cli.ts` | Trusted initialization, project/remote registration, stdin-only credential management, `doctor` dispatch |
| `src/doctor.ts` | Nonsecret runtime, credential-store, GitHub CLI, SSH agent and per-remote diagnostics |
| `src/path-policy.ts` | Local root containment, sensitive-path denial, mutation protection |
| `src/files.ts` | Bounded text reads/search, exact editing, hashes, guarded local file operations |
| `src/processes.ts` | Optional OS-user process sessions, bounded buffers/lifetimes and shutdown |
| `src/workspace.ts` | Binary local snapshots/transfers, common filters, portability and link checks |
| `src/sync.ts` | Baseline comparison, conflict decisions, paginated session plans, revalidation and apply progress |
| `src/remote/types.ts` | Provider/config/credential contracts and minimal `RemoteFileSystem` interface |
| `src/remote/{ftp,sftp,s3}.ts` | Provider transport, credential use, remote path/revision checks, capability-specific commit semantics, authenticated identity |
| `src/remote/sftp.ts`, `src/remote/ssh-key-path.ts` | SFTP over node-ssh (the only SSH client API used in `src/`); `privateKeyPath` resolution (`~/`, absolute POSIX and Windows forms) and key file checks |
| `src/remote/github.ts` | GitHub branch deployer (snapshots, trees, blobs, one nonforce commit) and transport selection |
| `src/remote/github-release.ts` | GitHub release deployer (release lookup, verified asset downloads, create-only uploads, staged replacement) |
| `src/remote/github-api.ts` | Shared GitHub plumbing: HTTP and `gh` transports, upload-root derivation, deadlines, bounded rate-limit retries, sanitized errors |
| `src/remote/github-cli.ts` | GitHub CLI discovery and trust checks, version/auth checks, constructed environment and `gh api` request/response handling |
| `src/remote/factory.ts` | Resolves only the credential a remote's authentication mode needs, late, and constructs the adapter |
| `src/server.ts` | Strict MCP schemas, annotations, service dispatch, bounded protocol results |
| `src/sync-cli.ts` | Human/automation status and preview/apply commands using the same sync service |
| `src/cli.ts`, `src/index.ts` | CLI dispatch, stdio transport, diagnostics and lifecycle (`index.ts` is the thin entry point) |
| Build/release scripts | Standalone bundle, license inventory, manifest parity and allowlisted archive |

Services do not call language models. The registry does not decide user intent or
change policy. Provider adapters do not decide which side wins a conflict.
The operator CLI is separate from the MCP tool registry and is not exposed as
an authority-changing tool.

```mermaid
flowchart TD
  Operator["Operator CLI"] --> Profile["Private profiles"]
  Profile --> Policy["Immutable startup policy"]
  Host["Claude / Codex"] --> Registry["MCP tool registry"]
  Policy --> Registry
  Registry --> Local["Local file / process services"]
  Registry --> Sync["Sync planner and apply"]
  Profile -->|"named credential, decrypted per connection"| Sync
  Keystore["OS credential store (vault key only)"] --> Profile
  Sync --> Providers["Provider adapters"]
  Providers -->|"GitHub when installed"| GH["gh api (internal runner)"]
  Sync --> State["Private project baseline"]
```

## Startup and authority

`--help`/`--version` do not read user policy. Administrative commands operate on
private configuration without starting MCP or contacting providers. Other modes
resolve the stable private home, validate file policy independently of environment
overrides, canonicalize local paths, and protect private data/runtime paths.

The default is `~/.devsolux/remote`. An explicit config moves the data directory
to its parent; a simultaneously supplied `REMOTE_MCP_HOME` must agree. The profile
store validates OS ownership/permissions and rejects links. No implicit cwd grant
occurs. Missing default policy produces an unconfigured server;
malformed existing policy prevents startup.

Local write and exec grants are independent. Named project registration authorizes
its existing local root, pull requires local-write permission, and push requires
a project-specific grant. Effective policy is frozen for the server lifetime.
Credentials remain separate and are decrypted for each new remote connection.

## Credentials

`CredentialStore` is the only credential registry. It keeps names, types and
update times in `credentials.vault.json` beside AES-256-GCM ciphertext, and asks a
`KeyProtector` for the one 256-bit key of that home. Production protectors are
chosen by platform only and call OS tools through the internal helper runner:
`/usr/bin/security` (macOS Keychain), `secret-tool` (Secret Service), or Windows
PowerShell 5.1 with DPAPI. Keeping only a fixed-size key in the OS store avoids
OS entry-size limits for SSH keys, and the encryption uses Node's built-in crypto
rather than custom cryptography. Test protectors exist only under `test/` and use
backend names a production vault never accepts.

Remotes may also authenticate without a stored secret, through mechanisms the OS
or provider tools already manage: an SSH agent or a `privateKeyPath` key file, a
named AWS profile, or GitHub CLI's own login. The factory resolves a stored
credential only for modes that need one, as late as possible.

## GitHub deployers and transports

Two deployers sit above one transport boundary. The branch deployer owns snapshots,
trees, blobs, commits and the nonforce branch update; the release deployer owns
release lookup, asset listing, verified downloads, create-only uploads and staged
replacement. Neither knows which transport is in use, and the sync engine sees only
`RemoteFileSystem` with honest capabilities (`atomicBatch` true for a branch commit,
false for release assets). Below them, a two-member transport boundary sends the
same REST requests either through `gh api` (GitHub CLI, preferred whenever
installed) or through the HTTPS client (only when `gh` is absent). Selection happens at
connect time and is deterministic; a request is never retried through the other
transport. Each transport reports an identity (the `gh` account or a token digest)
that plans are bound to.

A project is explicit on every remote request. Each project has a separate
baseline under `state/<project>/baseline.json`; case-only project name collisions
are rejected because these directories must remain distinct across filesystems.

## Provider interface

A `RemoteFileSystem` exposes `list`, `read`, `commit`, `close`, an optional
`assertWritable` that lets a push preview refuse paths the remote cannot store
(release assets are flat), and an opaque
`identity` describing its transport and authenticated principal (a per-process
keyed digest, never a secret). Paths are
relative POSIX paths validated by a common module. Reads return bytes and an
opaque revision. Commits receive byte buffers and the expected revision or null
for create-only work. Optional snapshot revisions support repository-wide checks.
Adapters also advertise `conditionalWrites` and `atomicBatch` separately.

This contract avoids pretending FTP/SFTP can offer S3 conditional object writes,
or that a multi-object S3 batch is a GitHub commit. Adapters normalize errors and
report confirmed/uncertain progress without leaking credentials or server details.
Transport seams enable deterministic provider tests without live account writes.

## Comparison and apply

The local workspace loads mandatory filters, the root `.gitignore` and
`.remoteignore`, and configured excludes. Local and remote bytes are hashed;
comparison uses the previous successful baseline to distinguish one-sided changes,
first-sync differences, and conflicts. Status does not save state.

A plan captures source/target hashes, rule and baseline fingerprints, provider
revisions, intended changes, and skipped/conflicting paths. It is bounded, lives
in memory for ten minutes, and is single-use. Applying it acquires a private
project lock and a lock for the destination (shared by every project that targets
the same FTP/SFTP server, S3 bucket, GitHub branch or GitHub release), serializes local mutations, reopens the remote, refuses
the plan if the remote identity or capabilities changed, and rechecks state before
transfer. Remote snapshot reads use bounded concurrency (four requests). It never deletes. A successful batch atomically saves the next
baseline; partial failure reports progress without rollback.

Files are committed according to the provider's actual guarantees. Local/FTP/SFTP
hash checks leave race windows. S3 uses conditional per-object PUT. GitHub builds
one commit and uses a nonforce branch update after rechecking the head; force-rewind
races mean this is not exact expected-head CAS. See [sync semantics](sync.md).

## Local files and processes

Text reads hash the complete exact bytes even when returning a slice. Replacement
requires the current hash; exact edits also require an occurrence count. Exclusive
creation and no-clobber moves protect unexpected destinations. Atomic replacement
prevents partial-file visibility, not every race with an unrelated process.

Owned process UUIDs identify sessions. Spawn/exit events determine observed status;
output uses a bounded UTF-8 ring with absolute byte cursors. Active and retained
completed sessions are bounded independently. The initial cwd is authorized, but
execution runs with OS-user authority and is not sandboxed by file-tool roots.

## Distribution

The repository root is a marketplace: `.claude-plugin/marketplace.json` (Claude
Code) and `.agents/plugins/marketplace.json` (Codex) both name the `plugin/`
directory as the plugin. That directory holds only `.claude-plugin/plugin.json`
and `.mcp.json` (Claude Code), the portable `plugin.json` and `mcp.json` (Codex
and Antigravity), the bundled `dist/remote.mjs` with its license inventory, and
copies of `LICENSE` and `NOTICE`. Hosts copy only the plugin directory, and the
development `package.json` and lockfile stay outside it, so no host installs npm
packages for the plugin. Each host expands its plugin-root variable and starts the
same `plugin/dist/remote.mjs`, whose installation protection covers `plugin/`. Windows private storage and DPAPI also require built-in Windows
PowerShell 5.1; macOS uses the built-in `security` tool; Linux credential storage
uses the distribution's `secret-tool`. GitHub CLI is optional and never installed
by Remote MCP.

`package.json` is the version authority. The generator derives the six host
metadata files and the plugin's license and notice copies from it and shares launch metadata for the one server. Offline
validation checks the official portable schemas and the two catalogs' effective
routes. The package has no authored skills, hooks, or agents. The build embeds
the version. esbuild bundles the official MCP SDK, provider libraries, and
supporting packages. SSH optional native accelerators are intentionally omitted;
upstream JavaScript fallback code and embedded WASM remain in the single artifact.
No npm installation, external SSH binary, native compiler, runtime sidecar, or
first-call download is required by the release bundle.

The runtime and license inventory are generated in `plugin/dist/` and committed, so
hosts can install from the GitHub repository; `make ci` fails when a fresh build
differs.
The release packer includes both in the archives and excludes private profiles,
state, dependencies, and temporary artifacts. [Verification](verification.md)
records the platforms and routes exercised by the local checks.

## Official references

- [OpenAI plugin packaging](https://developers.openai.com/plugins/build/plugins)
- [OpenAI local desktop plugins](https://developers.openai.com/plugins/deploy/desktop-only)
- [Codex developer commands](https://learn.chatgpt.com/docs/developer-commands)
- [Claude manifest reference](https://code.claude.com/docs/en/plugins/manifest-reference)
- [Claude marketplace reference](https://code.claude.com/docs/en/plugins/marketplace-reference)
- [Agent Plugins MCP specification](https://agent-plugins.org/plugin-authors/mcp-servers)
- [MCP TypeScript SDK](https://ts.sdk.modelcontextprotocol.io/server)

The uploaded guide informed the initial design. Current schemas, official
references, and available CLIs were checked for packaging. Provider behavior is
specified in [configuration](configuration.md) and [sync](sync.md), with its
own primary references and explicit deployment limits.
