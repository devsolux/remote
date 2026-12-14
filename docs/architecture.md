# Architecture

## Decision

Remote MCP 1.0.0 is one TypeScript package, one bundled Node executable, and one
local stdio MCP contract shared by Claude and Codex. A small provider adapter
connects each named project directly to FTP/FTPS, SFTP, S3-compatible storage, or
GitHub. The same services support a trusted operator CLI.

The supplied archive's remote-device feature depended on an external vendor
backend that was not included. The replacement implements explicit provider
connections without a vendor relay, device-account system, database service, UI
runtime, second reasoning model, or multi-package deployment framework.

## Responsibility boundaries

| Component | Responsibility |
| --- | --- |
| Claude/Codex host | User intent, tool choice, host approval, result presentation |
| Host manifests | Marketplace identity/discovery and launch of the shared bundled runtime |
| `src/config.ts` | Strict configuration, canonical project roots, limits, immutable policy |
| `src/profile-store.ts` | Home selection, private JSON I/O, atomic replacement, locks, typed credential store |
| `src/admin-cli.ts` | Trusted initialization, project/remote registration, stdin-only credential management |
| `src/path-policy.ts` | Local root containment, sensitive-path denial, mutation protection |
| `src/files.ts` | Bounded text reads/search, exact editing, hashes, guarded local file operations |
| `src/processes.ts` | Optional OS-user process sessions, bounded buffers/lifetimes and shutdown |
| `src/workspace.ts` | Binary local snapshots/transfers, common filters, portability and link checks |
| `src/sync.ts` | Baseline comparison, conflict decisions, paginated session plans, revalidation and apply progress |
| `src/remote/types.ts` | Provider/config/credential contracts and minimal `RemoteFileSystem` interface |
| `src/remote/{ftp,sftp,s3,github}.ts` | Provider transport, credential use, remote path/revision checks, capability-specific commit semantics |
| `src/server.ts` | Strict MCP schemas, annotations, service dispatch, bounded protocol results |
| `src/sync-cli.ts` | Human/automation status and preview/apply commands using the same sync service |
| `src/index.ts` | CLI dispatch, stdio transport, diagnostics and lifecycle |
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
  Profile -->|"named credential"| Sync
  Sync --> Providers["Provider adapters"]
  Sync --> State["Private project baseline"]
```

## Startup and authority

`--help`/`--version` do not read user policy. Administrative commands operate on
private configuration without starting MCP or contacting providers. Other modes
resolve the stable private home, validate file policy independently of environment
overrides, canonicalize local paths, and protect private data/runtime paths.

The default is `~/.devsolux/remote`. An explicit config moves the data directory
to its parent; a simultaneously supplied `REMOTE_MCP_HOME` must agree. The profile
store validates OS ownership/permissions and rejects links. No legacy import or
implicit cwd grant occurs. Missing default policy produces an unconfigured server;
malformed existing policy prevents startup.

Local write and exec grants are independent. Named project registration authorizes
its existing local root, pull requires local-write permission, and push requires
a project-specific grant. Effective policy is frozen for the server lifetime.
Credentials remain separate and are read for each new remote connection.

A project is explicit on every remote request. Each project has a separate
baseline under `state/<project>/baseline.json`; case-only project name collisions
are rejected because these directories must remain distinct across filesystems.

## Provider interface

A `RemoteFileSystem` exposes `list`, `read`, `commit`, and `close`. Paths are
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
project lock, serializes local mutations, reopens the remote, and rechecks state
before transfer. It never deletes. A successful batch atomically saves the next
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

Both marketplace catalogs use the repository root. Claude Code loads
`.claude-plugin/plugin.json` and `.mcp.json`; Codex uses portable `plugin.json`
and `mcp.json`. Each host expands its plugin-root variable and starts the same
`dist/remote.mjs`. Windows private storage also requires built-in Windows PowerShell.

`package.json` is the version authority. The generator derives the six host
metadata files from it and shares launch metadata for the one server. Offline
validation checks the official portable schemas and the two catalogs' effective
routes. The package has no authored skills, hooks, or agents. The build embeds
the version. esbuild bundles the official MCP SDK, provider libraries, and
supporting packages. SSH optional native accelerators are intentionally omitted;
upstream JavaScript fallback code and embedded WASM remain in the single artifact.
No npm installation, external SSH binary, native compiler, runtime sidecar, or
first-call download is required by the release bundle.

The runtime and license inventory are generated in the ignored `dist/` directory.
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
