# Changelog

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

See the [migration guide](docs/migration.md) and [verification record](docs/verification.md).
