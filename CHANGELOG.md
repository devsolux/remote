# Changelog

## Unreleased

Fixes from an ECC review (TypeScript, security, and silent-failure passes):

- File tools no longer write Git internals (`.git/`), `.mcp.json`, Claude settings and
  hooks, or Codex `config.toml`, so `allowWrite` cannot become command execution
  through `core.fsmonitor`, Git hooks, or agent-host hooks.
- Toggling `allowPush`/`allowPull` or renaming a remote's credential no longer resets
  the sync baseline; existing baselines remain valid. `sync_plan` and `sync_apply`
  now report `baseline_reset`.
- A missed `remoteTimeoutMs` deadline is reported as `IO_ERROR`, not `CANCELLED`.
  A second apply waits for the project lock up to the remote timeout, and lock
  conflicts say whether the holding process is still running.
- Sync never transfers, lists, or previews common credential files in either direction:
  `.npmrc`, `.netrc`/`_netrc`, `.git-credentials`, SSH private keys, `*.pem`, `*.key`,
  `*.ppk`, `.aws/`, and `.ssh/`, at any depth and in any letter case. Ignore-file
  negations cannot re-include them.
- Private config, credentials, and stdin JSON accept a UTF-8 BOM.
- New local files follow the process umask instead of `0600`; a failed temporary-link
  cleanup after a create is reported instead of leaving an unreadable file.
- CLI option errors report `INVALID_ARGUMENT`. Internal errors log their error class
  to stderr. A failure exit code survives a later shutdown, and a transport
  buffer overflow exits 1.
- Blank commit messages are refused at preview time. `sync_apply` bounds
  `completed_paths` by `maxOutputBytes`. `list_directory`/`search_files` report `/`
  paths on Windows. `remote add` refuses a saved credential of a different type.
- Cleanup failures no longer mask the original error. Reads verify the opened file's
  device and inode.
- Release ZIPs exclude `.DS_Store`/`Thumbs.db`. `npm run check` compares the tracked
  bundle before tests rebuild it, and also checks generated manifests and tool schemas.
  CI actions are pinned to commit SHAs, and checkout no longer persists credentials.
- The Makefile works for this project: `remote.sh`, the `probe/` SDK client, and
  scripts for packages, schemas, `SOURCE-MANIFEST.json`, archives, signing,
  inspection, confined install, run audit, preflight, and doctor. It adds granular
  targets for each npm script.

## 1.0.0 — 2026-10-21

Initial standalone Remote MCP release prepared from the supplied incomplete archive.

- One bundled Node/TypeScript stdio MCP runtime for Claude and Codex, plus a local CLI.
- Marketplace `devsolux-remote`, plugin `remote`, and consistent version 1.0.0.
- Portable host manifests and installation without npm/build lifecycle hooks.
- 22 tools covering controlled local files, owned process sessions, named projects,
  remote reads/status, and reviewed synchronization.
- Direct FTP/FTPS, pinned-host SFTP, S3-compatible, and GitHub adapters.
- Preview-first push/pull, binary-safe transfers, hash-based baselines, explicit
  conflict preference, bounded session plans, and no automatic deletions.
- Provider-specific conditional/atomic guarantees, stale-preview refusal, progress
  on partial failure, and no misleading rollback promise.
- Private `~/.devsolux/remote` home for configuration, separate plaintext credentials,
  and per-project state; POSIX permissions and native Windows ACL handling.
- Explicit UTF-8 decoding for Windows ACL requests, including Unicode home paths.
- S3 endpoint isolation from ambient AWS environment and shared-profile overrides;
  regression coverage uses the real SDK's resolution, signing, and serialization.
- Operator-only init/remote/project/credential CLI; secrets enter through stdin,
  never MCP tools or command arguments.
- Immutable policy, automatic canonical project roots, independent local write/exec
  grants, project-specific push permission, and private-storage read denial.
- Root ignore files and project excludes, mandatory sensitive/generated-file ignores,
  link rejection, and common cross-platform naming/collision checks.
- Strict TypeScript, locked dependencies, standalone relocation checks, deterministic
  provider fixtures, reproducible packaging, third-party licenses, and configured CI.
- Exact-minimum Node 22.12.0 compatibility check alongside the Node 22/24 OS matrix.
- Real loopback FTP/FTPS and SFTP checks of the bundled CLI/MCP runtime, including
  binary synchronization and rejection of untrusted hosts before authentication.
- Removed inherited vendor backend integration, telemetry, experiments, document UI,
  automatic browser downloads, old installers, unrelated skills, and legacy auto-import.

See [migration](docs/migration.md) for changed contracts and
[verification](docs/verification.md) for actual checks and remaining deployment limits.
No public repository, package publication, tag, live-provider write, or host-account
installation was created automatically by preparing this release.
