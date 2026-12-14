# Verification record — 1.0.0

## Release checks (2026-12-14)

Both npm lockfiles were refreshed against the public registry. `npm ci` installed
their pinned dependency trees with lifecycle scripts disabled. `npm audit`
reported zero known vulnerabilities for each lockfile on this date. The Node 24
type declarations are pinned to the latest compatible major for the runtime
floor. TypeScript 7 and Zod 4 were verified with the existing strict checks and
the regenerated tool schemas.

| Node on macOS ARM64 | npm | `npm run check` |
| --- | --- | --- |
| 24.0.0 | 11.3.0 | 151 passed, 4 skipped, 0 failed |
| 24.24.0 | 11.21.3 | 151 passed, 4 skipped, 0 failed |
| 26.15.0 | 11.21.3 | 151 passed, 4 skipped, 0 failed |

The exact minimum Node binary was verified against Node.js's published checksum.
The four platform skips require Windows ACLs or a case-sensitive filesystem.
The local suite allowed the loopback fixtures inside a private scratch copy.
The independent MCP SDK 1.32.2 probe found all 22 tools and verified denied file
access in an empty profile. These checks cover the distribution over stdio.
Host installation and loading and live provider accounts remain unverified for
the refreshed bundle.

## Host contracts (2026-12-14)

The checkout and extracted plugin archive each have one package root. The
package name `@devsolux/remote`, plugin name `remote`, and catalog name
`devsolux-remote` retain their existing roles. `scripts/packages.mjs` generates
both manifests, both catalogs, and both launch configurations from shared
metadata. The only shipped host component is the `remote` stdio server with 22
tools. Its private policy still controls file, process, and named-project access.

| Surface and exact evidence | Effective package and install source | Offline checks | Host validation | Install, load, and host behavior |
| --- | --- | --- | --- | --- |
| Claude Code 2.1.282 on macOS ARM64, installed release. Official docs also reviewed with 2.1.346 current. | `.claude-plugin/marketplace.json` uses `./` relative to the marketplace root. `.claude-plugin/plugin.json` and default `.mcp.json` supply one stdio server. The entry supplies no extra components. The loader expands `CLAUDE_PLUGIN_ROOT` against its effective plugin root. Local marketplace registration targets the built checkout or extracted ZIP. | Pass | `claude plugin validate --strict` passed on both manifests. | Each not run |
| Codex CLI 0.177.4 on macOS ARM64, installed release, commit `50c90d2e9294930c2a5ee77eb106498f1e2a096e` (2026-12-12). | `.agents/plugins/marketplace.json` uses `source: local` with `./` relative to the marketplace root. The entry has `AVAILABLE` and `ON_INSTALL` policies. Agent Plugins 1.0.0 root `plugin.json` and `mcp.json` supply one stdio server. `PLUGIN_ROOT` expands in stdio arguments. The inline OpenAI extension supplies presentation and takes precedence over compatibility metadata. Use the built checkout or extracted ZIP. | Pass | Release loader and tests inspected. Local CLI help confirmed the command forms. No native validator invoked. | Each not run |
| Antigravity CLI 1.5.9, released 2026-11-14. No local `agy` binary. | The documented local-directory route uses the extracted `plugin.json` and portable `mcp.json` to configure the `remote` stdio server. Antigravity ignores `.mcp.json`, which the ZIP includes for Claude Code. | Portable schema pass | Not run | Each not run |
| DeepSeek Harness Desktop `dsh-v0.3.0-rc.2`, prerelease, commit `3c8592f5417a5cb74e52832ac656260f3a3b58ee` (2026-12-14). Local macOS app metadata reports `0.3.0-rc.1`. | Settings can point its stdio MCP manager at the extracted bundle. A native package would require a separately verified Desktop bundle and install source. | Standalone stdio relocation passed | Not run | Each not run |
| Codex in the ChatGPT desktop app | The ZIP provides `.agents/plugins/marketplace.json`, the portable manifest, and local stdio for the documented desktop marketplace route. | Portable schema and catalog pass | Not run | Each not run |

Reviewed official documents and schemas on **2026-12-14**. Claude's current
manifest and install references describe default MCP discovery and separate
marketplace registration, install, update, and removal. Exact syntax for the
installed CLI was checked from its help. [Claude Code 2.1.282 release](https://github.com/anthropics/claude-code/releases/tag/v2.1.282) · [Manifest reference](https://code.claude.com/docs/en/plugins/manifest-reference) · [Marketplace creation](https://code.claude.com/docs/en/plugins/create-marketplace) · [Installation](https://code.claude.com/docs/en/plugins/install).

Codex's tagged loader fixes the portable MCP path to `mcp.json`. The removed
`requires_local_executor` key belongs to remote directory release data, and the
local plugin manifest did not consume it. The bundled server continues to use
local stdio. The `marketplace upgrade` command and cache refresh behavior are
confirmed by tagged source and installed help. [OpenAI packaging](https://developers.openai.com/plugins/build/plugins) · [Codex developer commands](https://learn.chatgpt.com/docs/developer-commands?surface=cli) · [Tagged manifest loader](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core-plugins/src/agent_plugin_manifest.rs) · [Tagged MCP config tests](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/codex-mcp/src/plugin_config_tests.rs) · [Tagged marketplace loader](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core-plugins/src/marketplace.rs).

The canonical manifest URL for 1.1.0 returned HTTP 404. Antigravity's 1.1.0
documentation identifies the App as a supported surface. The two verified
schemas below use 1.0.0, with internal MCP references and the Draft 2020-12
metaschema bundled by Ajv. The recurring check loads local schema bytes only.
[Agent Plugins specification](https://agent-plugins.org/specification) · [Schema index](https://agent-plugins.org/schemas) · [Agent Skills specification](https://agentskills.io/specification) · [Antigravity build docs](https://antigravity.google/docs/build-plugins/) · [Antigravity release notes](https://antigravity.google/docs/changelog/#cli) · [Native schema](https://antigravity.google/schemas/v1/plugin.json).

DeepSeek's tagged Desktop docs identify separate ownership of the Desktop profile
and normal CLI profiles. The Desktop MCP manager can configure a local process
through Settings independently of native bundle installation. Its config accepts
`stdio`, a command, and an argument array. [Desktop release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.3.0-rc.2) · [Desktop profile](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/apps/desktop/README.md#installation-ownership) · [Tagged MCP manager](https://github.com/deepseek-ai/deepseek-harness/blob/3c8592f5417a5cb74e52832ac656260f3a3b58ee/packages/mcp/mcp-manager/README.md) · [Bundle packaging](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/docs/user/develop/basic/publish.md).

The Elephant-Goldfish Model reference at `0ea9ff6db731676878ede3385cf99a2e4fdf0c16`
(2026-12-11) packages complete skill/resource trees and has additional adapters
and native manifests. Its root manifest has no Agent Plugins `$schema`. Remote
MCP has a different payload and uses the canonical 1.0.0 schema. The reference
source was read from its pinned archive. [Reference layout and harness routes](https://github.com/google/elephant-goldfish-model/blob/0ea9ff6db731676878ede3385cf99a2e4fdf0c16/docs/harnesses.md).

| Pinned upstream bytes | SHA-256 |
| --- | --- |
| [plugin.schema.json](https://agent-plugins.org/schemas/1.0.0/plugin.schema.json) | `0a4aad95ce337878ad38802ebf0daa3fde76abe3f65400c86bcbb1ec0b3ab883` |
| [mcp.schema.json](https://agent-plugins.org/schemas/1.0.0/mcp.schema.json) | `6539175bfcdf43085855183e86da40ea94b166547a72b47ae9a0a390516d3acb` |

See the release checks above for verification of the bundled server. The host
contracts describe the documented installation routes and their verification limits.

## Historical verification (2026-10-21)

Checked on **2026-10-21**, in Linux using **Node v22.12.0 / npm 10.9.0** and
**Node v24.19.0 / npm 11.9.0**.
This record distinguishes executed checks from configured CI and remaining
target-host checks. The project, package, and plugin version remains **1.0.0**.

### Release gate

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

### Continued verification and fixes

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
- The then-minimum Node **22.12.0** was downloaded from the official Node
  distribution and checked against its published SHA-256 digest. The earlier CI
  matrix paired that exact Linux version with Node 22 and 24.

The full gate ran from a private temporary copy with the environment's approved
subprocess execution. The default execution sandbox suppresses some nested Node
pipe output and blocks native CLI execution. In the unrestricted view, the shared
workspace ancestor is writable by other users; the product correctly rejects it
for private credential storage. Moving the test copy to a private temporary
directory preserved those checks. Product permissions and test assertions were
not weakened. Source, test, build, manifest, and generated runtime files were
compared with the delivered project after verification.

### Packaging and external validators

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

### Remaining target-host verification

- External FTP/FTPS, SFTP, S3-compatible, and GitHub interoperability has not been
  exercised with real accounts. Local protocol peers establish transport coverage;
  they do not represent every server's behavior or implicit FTPS. Use disposable
  deployment endpoints to check TLS, SSH pins/POSIX rename, S3 preconditions,
  GitHub branch protection, and provider permissions.
- The October run was on Linux. Windows ACL/editor-save behavior, Unicode paths,
  and process-tree termination require actual Windows execution.
- Installation through the four GitHub marketplace commands has not been run
  against a published copy of this update, and signed-in desktop host behavior
  was not exercised. No host account settings were changed.
- This preparation did not publish GitHub/npm content or create a Git commit,
  tag, push, deployment, or marketplace directory submission.
- The dependency audit is a point-in-time advisory check. Credentials are stored
  as plaintext protected by OS permissions; the provider concurrency and local
  process boundaries in [SECURITY.md](../SECURITY.md) still apply.

See [release procedure](releasing.md) for publication and real-host smoke checks.
