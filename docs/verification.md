# Verification record — 1.0.0

Checked on **2026-10-21**, in Linux using **Node v22.12.0 / npm 10.9.0** and
**Node v24.19.0 / npm 11.9.0**.
This record distinguishes executed checks from configured CI and remaining
target-host checks. The project, package, and plugin version remains **1.0.0**.

## Release gate

`npm run check` completed successfully on both Node versions after the final
source change:

- **137 tests discovered; 135 passed, 0 failed, 2 skipped on each Node version.**
- Strict TypeScript source and test compilation passed.
- Both marketplace entries, plugin identities, versions, and host launch
  configurations passed the offline consistency validator.
- The bundled runtime and generated dependency licenses matched a fresh build
  byte for byte.

| Test area | Observed result | Coverage |
| --- | --- | --- |
| Operator CLI | 2 passed | Real bundled CLI subprocesses, init/remote/project/credential lifecycle, secret-free output, denied push before any connection |
| Configuration | 7 passed | Closed defaults, strict schemas, immutable snapshots, private-home resolution, project roots, provider validation |
| Local filesystem | 18 passed | Root confinement, links, sensitive/protected paths, encoding/limits, stale writes, edits, moves, search |
| FTP/FTPS | 11 passed | Paths and listings, exact bytes, bounded streams, TLS policy, staging/rechecks, partial progress, cancellation and timeouts |
| FTP/FTPS real transport | 3 passed | Bundled CLI, passive TCP transfers, binary pull/push and replacement, trusted TLS control/data, certificate rejection before credentials |
| GitHub | 11 passed | Pinned snapshots and blob hashes, one commit, preserved modes, branch races, unsafe/truncated trees, deadlines, uncertain ref updates |
| MCP protocol | 2 passed | Actual stdio initialization, discovery of 22 tools, strict arguments, local workflows, denied/unknown projects, clean protocol output |
| Distribution | 2 passed | Both host launch definitions relocated without node_modules, paths with spaces, required licenses, version/missing-bundle failures |
| Processes | 13 passed | Real children, stdin/output/cursors, authority gates, limits, timeout/cancellation, descendant and shutdown cleanup |
| Private profiles | 8 passed, 2 skipped | Separate typed credentials, atomic writes/locks, secret-free errors, strict UTF-8, symlink/hardlink/permission rejection; Windows editor-save and Unicode-path ACL cases skipped on Linux |
| S3-compatible storage | 9 passed | Bounded pagination/streams, opaque ETags, conditional reads/creates/replacements, unsupported-precondition failure, partial/uncertain progress |
| S3 real SDK pipeline | 1 passed | Ambient endpoint isolation, explicit custom endpoints, SigV4 signing, serialized conditional write headers; no external transport |
| SFTP | 13 passed | Host-key pin, authentication selection, canonical roots and links, bounded handles, temporary files, stale checks, POSIX rename, deadlines |
| SFTP real transport | 2 passed | Isolated standalone bundle, pinned TCP/SSH authentication, binary transfers, MCP reads, POSIX replacement, bad-pin rejection before authentication |
| Sync engine | 14 passed | Binary transfers, baselines, first-sync conflicts, stale plans, deletion policy, partial batches, permissions, pagination, capacity, portable paths |
| Workspace snapshots | 19 passed | Real filesystem fixtures, ignore precedence and mandatory exclusions, case/Unicode conflicts, empty directories, links, bounded traversal, guarded replacement |

Provider fault tests use deterministic protocol/SDK/fetch doubles. Additional
FTP/FTPS and SFTP integration tests invoke the actual release bundle against
independent loopback protocol peers over TCP/TLS/SSH. S3 endpoint/signing tests
exercise the real SDK with a terminal capture handler, so even a regressed
destination cannot make an external request. Workspace, profile, process, CLI,
and MCP integration checks use real local files and subprocesses. No external
provider account was contacted by the test suite.

## Continued verification and fixes

- A regression reproduced an S3 authority defect: inherited `AWS_ENDPOINT_URL*`
  or shared-profile endpoint settings could choose HTTP despite the Remote MCP
  definition's HTTPS policy. The client now ignores those endpoint sources.
  The real SDK regression verifies global/service environment overrides, shared
  profile overrides, preserved explicit endpoints, signed requests, and serialized
  create/replace preconditions without opening a network connection.
- Windows ACL requests now decode stdin with an explicit strict UTF-8 reader.
  The prior use of `Console.In` could interpret a Unicode private path through a
  different Windows console code page. A Windows-only credential lifecycle
  regression covers a path containing accented, Japanese, and supplementary
  Unicode characters. Native Windows execution remains pending.
- Three real FTP/FTPS tests passed: passive transfer and EPSV/PASV fallback,
  exact binary pull/push and replacement, incorrect-password rejection, trusted
  explicit FTPS with encrypted control/data, and issuer/hostname validation
  before submitting credentials. The independent peer uses Node TCP/TLS APIs;
  its embedded certificate/key material is explicitly synthetic and test-only.
- Two real SFTP tests passed using a lone copied runtime without node_modules:
  pinned SSH authentication, bounded short reads, binary push/status/pull,
  MCP text reads and binary-preview rejection, actual POSIX rename with mode
  preservation, and wrong-pin rejection before authentication or SFTP requests.
  The peer uses the public `ssh2.Server` raw subsystem API and a bounded SFTPv3
  wire implementation backed by real temporary filesystem handles.
- The exact supported minimum Node **22.12.0** was downloaded from the official
  Node distribution and checked against its published SHA-256 digest. CI now
  includes that exact Linux version alongside the existing Node 22/24 OS matrix.

The full gate ran from a private temporary copy with the environment's approved
subprocess execution. The default execution sandbox suppresses some nested Node
pipe output and blocks native CLI execution. In the unrestricted view, the shared
workspace ancestor is writable by other users; the product correctly rejects it
for private credential storage. Moving the test copy to a private temporary
directory preserved those checks. Product permissions and test assertions were
not weakened. Source, test, build, manifest, and generated runtime files were
compared with the delivered project after verification.

## Packaging and external validators

| Check | Observed result |
| --- | --- |
| Portable plugin and MCP schemas | Both passed the official Agent Plugins 1.0.0 JSON schemas using Ajv Draft 2020-12 |
| Official Claude marketplace validator | Claude Code **2.1.306**, `plugin validate <root> --strict`, exit 0 |
| Official Claude plugin validator | Claude Code **2.1.306**, `plugin validate <manifest> --strict`, exit 0 |
| Codex command forms | Codex CLI **0.159.2** help confirms `plugin marketplace add` and `plugin add PLUGIN@MARKETPLACE` |
| Locked dependency audit | **0 reported vulnerabilities**, including development dependencies |
| Standalone runtime | One bundled ESM entry point; relocation tests require no node_modules, compiler, SSH executable, native SSH accelerator, or WASM sidecar |
| Third-party notices | Generated license text covers bundled dependency contributions, including the FTP, SSH, S3, MCP, and ignore libraries |
| Release allowlist | Includes source, tests, docs, manifests, lockfile, runtime, and notices; excludes operator credentials, baselines, dependency trees, logs, caches, and the original legacy snapshot |

The Claude validator's separate public-directory submission check reports an
optional missing icon. That advisory does not fail plugin/marketplace validation
or prevent the requested Git marketplace distribution.

The release packer refuses stale bundles and invalid manifests, writes a standard
ZIP with deterministic ordering/timestamps, and emits a SHA-256 checksum. The
final archive is also checked for ZIP integrity and exact source/runtime bytes.

## Remaining target-host verification

- External FTP/FTPS, SFTP, S3-compatible, and GitHub interoperability has not been
  exercised with real accounts. Local protocol peers establish transport coverage;
  they do not represent every server's behavior or implicit FTPS. Use disposable
  deployment endpoints to check TLS, SSH pins/POSIX rename, S3 preconditions,
  GitHub branch protection, and provider permissions.
- Windows and macOS execution have not been performed in this workspace. CI is
  configured for Node 22/24 on Linux/macOS/Windows plus Node 22.12.0 on Linux, but
  configured jobs are not evidence of successful runs. Windows ACL/editor-save
  behavior, Unicode paths, and process-tree termination require actual Windows
  execution.
- Installation through the four GitHub marketplace commands has not been run
  against a published copy of this update, and signed-in desktop host behavior
  was not exercised. No host account settings were changed.
- This preparation did not publish GitHub/npm content or create a Git commit,
  tag, push, deployment, or marketplace directory submission.
- The dependency audit is a point-in-time advisory check. Credentials are stored
  as plaintext protected by OS permissions; the provider concurrency and local
  process boundaries in [SECURITY.md](../SECURITY.md) still apply.

See [release procedure](releasing.md) for publication and real-host smoke checks.
