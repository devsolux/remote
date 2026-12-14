# Verification record

## 2.4.0: bughunter Node.js white-box review (2026-12-14)

The bughunter `hunt-nodejs` classes were applied to the source as a white-box review
(the skill targets live web services; nothing was sent to any network target). On
macOS 27.2.1 ARM64 with Node 24.24.0:

| Class | What was checked | Result |
| --- | --- | --- |
| Prototype pollution | Every string-keyed store (config, vault, baseline, snapshots, plans, helper environments) | `Map` or null-prototype objects throughout; `JSON.parse` output is only copied by spread or `Object.fromEntries`. No finding |
| Code and template injection | `eval`, `new Function`, `vm`, dynamic `require`/`import`, template engines | None in `src/`. No finding |
| Command injection | Every `spawn`/`execFile` | All use `shell: false` and argument arrays; the process tool needs `allowExec`. No finding |
| `/proc/self/environ` and device reads | File reads with a root covering `/proc` or `/dev` | Only regular files are read, and a byte count different from the reported size (0 for `/proc` files) is refused. No finding |
| FTP passive-mode redirection | basic-ftp 6.2.6 PASV handling | `allowSeparateTransferHost: false`, so the data connection must go to the control host. No finding |
| Path case on macOS | `realpath` folds `~/.SSH` to the stored `~/.ssh` | A folder created after startup with other case (`~/.AWS`) was readable: **fixed** |
| Secrets in sync | Mandatory exclusions | Private keys under other names, key stores and several tool credential files synced: **fixed** |
| Command-control files | Pull and file-tool write refusals | `.vscode/mcp.json`, `.cursor/mcp.json`, `.gemini/settings.json` were writable: **fixed** |

| Check | Observed result |
| --- | --- |
| New tests | `workspace.test.ts` (names, content detection incl. BOM, PuTTY and PGP, and non-keys such as public keys, certificates and quoted headers), `sync.test.ts` (keys on one or both sides reported as `private_key`, never transferred, absent from the baseline, refused by `remote_read_file`, no key bytes in the plan), `files.test.ts` (new MCP definition paths in any case; macOS case and NFD folding as a pure check on every OS and as a real `.AWS` folder on macOS) |
| `make ci` and `make security` | Both exit 0: **219 tests: 211 passed, 0 failed, 8 skipped** (the same 8 platform cases); `SOURCE-MANIFEST.json` current |
| Release 2.4.0 (after the version bump) | `make ci` exit 0 with the same totals; `node plugin/dist/remote.mjs --version` prints `Remote MCP 2.4.0`; `make dist` built `.build/remote-plugin-2.4.0.zip` with 23 files and its SHA-256 sidecar verified with `shasum -a 256 -c` |
| Mutation checks | Disabling content detection (2 failures), removing the new names (1) or extensions (1), the `remote_read_file` refusal (1), the MCP definition rule (1) or the macOS folding (1) each failed tests. A redundant step that dropped key paths from both snapshots changed no outcome, so it was removed instead of kept untested |

## 2.4.0: README deployment examples, public key refusal (2026-12-14)

The README's two deployment examples (GitHub branch deployer with SFTP, GitHub
release deployer with FTPS) were checked with the 2.3.0 bundle on macOS against a
throwaway `REMOTE_MCP_HOME`, without network writes and without touching the
keychain:

| Check | Observed result |
| --- | --- |
| Example JSON | All five blocks parse; the four remote definitions are accepted by `remote add`, and the FTP credential passes `validateCredential` (a copy without `password` is refused) |
| Example commands | `init --allow-write`, the four `remote add` and four `project add` commands succeed; two projects share each local folder and `--check-config` lists each folder once in `roots` |
| Variants named in the notes | SFTP with `auth: "privateKeyPath"`, SFTP with `agentSocket`, and FTPS with `"secure": "implicit"` on port 990 are accepted |
| `doctor` | Reports `site-pages` as a branch deployer and `cli-release` as a release deployer through the `gh` login, the SFTP agent socket as present, and the FTPS credential as missing (it was deliberately not saved); no vault or vault key was created |
| Deploy-only tip | Setting `"allowPull": false` on all four projects passes `--check-config`, and `pull site-pages` is refused with `ACCESS_DENIED` |

| Key-file example | The `privateKeyPath` variant of `site-server.json` (`~/.ssh/app_ed25519`) is accepted by `remote add`; `ssh-keygen -t ed25519 -f … -N ""` wrote the private key with mode `0600`, as the README says |
| Public key refusal (bundle) | `remote add` with `privateKeyPath` `~/.ssh/app_ed1453.pub` exits 1 with the fix in the message. With a real throwaway key, `push` reads the private key and fails only at the closed port; a copy of the `.pub` file under another name, made private, is refused as a public key before connecting |
| Public key refusal (tests) | `sftp.test.ts` and `config.test.ts`: 28 tests, 27 passed, 1 skipped (Windows). Removing the `.pub` path check failed 2 tests and removing the contents check failed 1; both were restored |

Not run: `credential set`, and any `push` against GitHub, an SFTP server or an FTPS
server, because the examples use placeholder accounts and hosts.

## 2.3.0: one long-lived Windows ACL checker, not yet run on Windows (2026-12-14)

Windows private storage ACL checks now go through one long-lived PowerShell
process. **This has not run on Windows**; the real checker runs only in the
Windows-only tests. On macOS 27.2.1 ARM64 with Node 24.24.0:

| Check | Observed result |
| --- | --- |
| `make ci` | Exit 0: **215 tests: 207 passed, 0 failed, 8 skipped** (the same 8 platform cases as 2.2.0); `SOURCE-MANIFEST.json` current (114 files) |
| `make security` | Exit 0 |
| `test/windows-acl.test.ts` | 10 tests, 1.6 s, against a fake checker speaking the same line protocol: 30 checks served by one process with refusals intact; idle stop and restart; Node exits with an idle checker; a silent, exiting, garbled or wrong-id checker replaced by one process per check; one-process checks fail closed (no answer is a timeout, anything but `ok` refuses, a start failure refuses); paths with Unicode, quotes and a line break arrive exactly as one request |
| Mutation checks | Three deliberate breaks were each caught: not unreferencing the checker (Node stayed running), accepting an answer with another request's id, and treating a missing verdict as a pass. The source was restored afterwards |
| Script comparison | Diffed against the 2.2.0 script: the ACL checks are unchanged; only the request loop, the verdict lines and a refusal of unknown actions are new |
| Release 2.3.0 (after the version bump) | `make ci` exit 0 with the same totals; `node plugin/dist/remote.mjs --version` prints `Remote MCP 2.3.0`; `make dist` built `.build/remote-plugin-2.3.0.zip` with 23 files and its SHA-256 sidecar verified with `shasum -a 256 -c` |

## 2.2.0: Windows fixes, not yet run on Windows (2026-12-14)

The fixes below were made from the log of the first Windows CI run (job
151678217755 on `7cb872c`: 8 failures and a 28-minute hang). No Windows machine
was available afterwards and GitHub Actions CI has been removed, so **none of
these fixes has run on Windows**. On macOS 27.2.1 ARM64 with Node 24.24.0:

| Check | Observed result |
| --- | --- |
| `make ci` | Exit 0: **205 tests: 197 passed, 0 failed, 8 skipped** (5 need Windows, 1 the opt-in Linux keyring, 2 a case-sensitive filesystem) |
| `make security` | Exit 0: gitleaks found no leaks in 16 commits; trivy reported 0 vulnerabilities, secrets and misconfigurations |
| Release 2.2.0 (after the version bump) | `make ci` exit 0 with the same totals; `node plugin/dist/remote.mjs --version` prints `Remote MCP 2.2.0`; `make dist` built `.build/remote-plugin-2.2.0.zip` with 23 files and its SHA-256 sidecar verified with `shasum -a 256 -c` |

| Windows failure in that log | Diagnosis | Change |
| --- | --- | --- |
| `mcp.test.js` never finished (cancelled after 28 minutes) | The folder removal hook ran before the hook that stops the server, failed with the server's working directory still inside it, and node:test then skipped the server shutdown | One hook stops the server, then removes the folder with retries |
| MCP startup failure test: `ACCESS_DENIED` | The test wrote its config straight into a temporary folder, which inherits open ACLs on Windows; refusing it is correct | The config goes in a new private subfolder |
| Editor atomic save: `ACCESS_DENIED` | Likely cause: Windows makes BUILTIN\Administrators the owner of files an elevated administrator creates (the runner's default), and private storage required the current user as owner | That owner is accepted, as in OpenSSH for Windows; access is still limited to this user and SYSTEM. A new Windows-only test checks that a file also granting Everyone is still refused |
| Two projects sharing a destination: wrong rejection after 7.3 s | Consistent with the second apply giving up on the 5-second lock wait while the first ran PowerShell ACL checks | The lock wait is 30 seconds on Windows; the test now prints the actual reason if it fails |
| Doctor: GitHub CLI `refused` | The test passed an empty environment, so no Windows install location was trusted for its fake `gh` | The test passes `LOCALAPPDATA` and `USERPROFILE` on Windows, and expects the OpenSSH named pipe there |
| GitHub CLI identity and Enterprise tests: `ACCESS_DENIED` | Same cause as the doctor test | Same change |
| Real DPAPI round trip: timed out after 30 s | **Cause not found.** The ACL helper, which works on that runner, differs in its environment, so the DPAPI helper now uses the same minimal environment and reads its request before loading System.Security | Unverified until it runs on Windows |

## 2.2.0: local-first verification (2026-12-14)

The GitHub Actions CI workflow was removed; all checks now run locally. On macOS
27.2.1 ARM64 (Apple M4) with Node 24.24.0, gitleaks 8.30.1, trivy 0.77.0 and
pre-commit 4.7.0:

| Check | Observed result |
| --- | --- |
| `make ci` | Exit 0: **204 tests: 197 passed, 0 failed, 7 skipped**, bundle and licenses match a fresh build, 8 host package files and the lockfile root match `package.json`, 22 tool schemas, `SOURCE-MANIFEST.json` current (111 files) |
| `make security` | Exit 0. gitleaks over all commits: **no leaks found**. trivy: 0 vulnerabilities in `package-lock.json` (dev dependencies included, since they are bundled) and `probe/package-lock.json`, 0 secrets, 0 misconfigurations. No workflows remain for actionlint or zizmor |
| `make audit` | npm audit: 0 vulnerabilities |
| `make hooks` | pre-commit installed `.git/hooks/pre-commit` and `.git/hooks/pre-push` |

**Scan triage.** Without exceptions, gitleaks reported 13 findings in history and
trivy reported 1. Each was reviewed:

| Finding | What it is |
| --- | --- |
| `generic-api-key` in `SOURCE-MANIFEST.json` | SHA-256 digests next to file names such as `github-api.ts` |
| `private-key` in `src/remote/sftp.ts` | PEM armor string literals used to detect encrypted key formats |
| `private-key` in the bundle (`plugin/dist/remote.mjs`, earlier `dist/remote.mjs`) | ssh2's PEM parsing regular expressions and the Ed25519 key that ssh2 1.17.0 signs one byte with to detect `crypto.sign` support. After evaluating both literals, the key body equals the one in `node_modules/ssh2/lib/protocol/constants.js` and is the bundle's only `BEGIN PRIVATE KEY` |
| `private-key` in `test/helpers/ftp-server.ts` | The documented throwaway TLS key of the loopback FTPS fixture |

`.gitleaks.toml` and `.trivyignore.yaml` allow exactly these, each for one rule in
the named files. A GitHub-token-shaped string placed in the allowlisted
`src/remote/sftp.ts` of a scratch repository was still reported, so the exceptions
do not disable other rules. The trivy vulnerability database was downloaded by
trivy itself on first use.

## 2.1.0: plugin moved into `plugin/` (2026-12-14)

On macOS 27.2.1 ARM64 with Node 24.24.0, after the host manifests, the bundle and
copies of `LICENSE` and `NOTICE` moved into `plugin/` and both marketplaces were
pointed at `./plugin`:

| Check | Observed result |
| --- | --- |
| `make check` | Exit 0: typecheck, **204 tests: 197 passed, 0 failed, 7 skipped** (the same Windows, Linux keyring and case-sensitivity skips), bundle and licenses match a fresh build, plugin and portable schemas pass, 8 host package files and the lockfile root match `package.json`, 22 tool schemas match |
| New regression test | Packaging validation fails for `package.json`, `package-lock.json` or `bun.lock` in `plugin/`, an unexpected file in `plugin/` or `plugin/dist/`, a plugin manifest left at the marketplace root, an edited `plugin/NOTICE`, and a marketplace source other than `./plugin` |
| `make dist` | `.build/remote-plugin-2.0.0.zip`, 23 files: root marketplaces, `plugin/`, notices, docs and the packaging self-check; the extracted copy passed packaging and portable-schema validation |
| Rebuilt bundle | SHA-256 `bcd0cf54…`. It differs from the v2.0.0 release asset only in the embedded `package.json` metadata (`bin`, `files`, `start` now name `plugin/dist/remote.mjs`) |

**Claude Code install from a clone of this change.** Claude Code 2.1.282, isolated
`CLAUDE_CONFIG_DIR` and empty private `REMOTE_MCP_HOME` in a scratch directory,
against a local clone carrying the uncommitted change:

| Step | Observed result |
| --- | --- |
| `claude plugin validate --strict` | Passed for `.claude-plugin/marketplace.json` and `plugin/.claude-plugin/plugin.json` |
| `claude plugin marketplace add` and `claude plugin install remote@devsolux-remote` | Marketplace added; plugin installed |
| Plugin cache | `cache/devsolux-remote/remote/2.0.0/` holds 8 files, 2.2 MB: the two manifest pairs, `dist/remote.mjs`, its license inventory, `LICENSE` and `NOTICE`. **No `node_modules`, `package.json` or lockfile** anywhere in the isolated configuration |
| Cached runtime | `dist/remote.mjs --version` prints `Remote MCP 2.0.0`; SHA-256 equals `plugin/dist/remote.mjs` |
| `claude mcp list` | `plugin:remote:remote` started with `node <clone>/plugin/dist/remote.mjs`: **Connected**. For a directory marketplace, Claude Code ran the plugin from its source folder |

**Claude Code install from GitHub.** After the move was pushed as `0f590a5`, the
same isolated setup ran `claude plugin marketplace add devsolux/remote` against
github.com. The marketplace clone was at `0f590a5`, `claude plugin install
remote@devsolux-remote` installed it, and the plugin cache held the same 8 files
(2.2 MB). `claude mcp list` reported the server started from the cached
`dist/remote.mjs` as **Connected**; that runtime printed `Remote MCP 2.0.0` and
matched the committed bundle's SHA-256. There was no `node_modules` anywhere in
the configuration. The only `package.json` and lockfiles were the repository's own,
inside the marketplace's git clone, where Claude Code installs nothing.

Codex and Antigravity were not run (no `codex` or `agy` binary on this machine).

**CI on `0f590a5`** (run 49303364774): `ubuntu-latest` passed, including the check
that the committed generated files match a fresh build. The macOS and Windows jobs
had not finished when this was recorded.

## Install from GitHub and first CI run (2026-12-14)

**Claude Code install from a clone of `main`.** Claude Code 2.1.282 on macOS 27.2.1
ARM64, with an isolated `CLAUDE_CONFIG_DIR` and an empty private `REMOTE_MCP_HOME`
in a scratch directory, against a fresh `git clone` of `main` at `1a88f4a` (the
commit that tracks `dist/`):

| Step | Observed result |
| --- | --- |
| `claude plugin marketplace add ./remote` | Marketplace `devsolux-remote` added |
| `claude plugin install remote@devsolux-remote` | Installed; `claude plugin list` shows version 2.0.0, enabled |
| `claude mcp list` | `plugin:remote:remote` started with `node …/dist/remote.mjs`: **Connected** |
| Cached copy | `cache/devsolux-remote/remote/2.0.0/dist/remote.mjs --version` prints `Remote MCP 2.0.0`; its SHA-256 equals the v2.0.0 release asset |
| Dependency install | Claude Code installed the lockfile's packages into the cached copy (115 top-level entries, about 95 MB, including devDependencies such as TypeScript and esbuild). esbuild's JavaScript launcher was left in place, consistent with the documented `--ignore-scripts`. The server does not load any of them. |

**Claude Code install from GitHub.** After `main` was pushed, the same isolated
setup ran `claude plugin marketplace add devsolux/remote` against github.com: the
marketplace clone was at `03ec89d`, `claude plugin install remote@devsolux-remote`
installed version 2.0.0, `claude mcp list` reported the server started from the
cached `dist/remote.mjs` as **Connected**, the cached runtime matched the release
asset's SHA-256, and the cache again held about 95 MB of installed packages.

The Codex CLI, ChatGPT desktop and Antigravity
GitHub routes were not run (no `codex` or `agy` binary on this machine); their
commands follow the vendors' documentation. Claude Code documents the dependency
install as running only when the plugin root has both `package.json` and a
lockfile, which the release ZIP does not contain; the ZIP route was not installed
here. [Claude Code plugin loading](https://code.claude.com/docs/en/plugins/loading.md#node-js-package-dependencies) ·
[OpenAI marketplace sources](https://developers.openai.com/plugins/build/plugins) ·
[Antigravity CLI plugins](https://antigravity.google/docs/plugins/?tab=cli).

**First CI run** (`ci` run 49296795787 on `7cb872c`, the v2.0.0 commit):

| Runner | Result |
| --- | --- |
| `ubuntu-latest` | 1 failure: gh discovery modelled a minimal `PATH` as `/usr/bin:/bin`, where the image ships `gh` |
| `macos-latest` (macOS 26 ARM64, Node 24.23.0) | 1 test cancelled at its 60 s timeout: the real SSH handshake test; 195 passed, including the real throwaway-keychain round trip |
| `windows-latest` | **Cancelled at the 30-minute job limit** inside `npm run check`: 174 passed, 8 failed, 1 cancelled, 21 skipped. Failures: the real DPAPI round trip (the PowerShell helper exceeded its deadline); `doctor` reported `gh` as `refused`, not `found`; two GitHub CLI tests whose fixture `gh` sits in a temporary folder that the Windows location rule refuses; the MCP handshake test (`EBUSY` removing its folder while a child still held it); the MCP startup test and the editor-atomic-save test (private storage in a new folder failed the protected-ACL check); and the shared-destination sync test (a different rejection than `CONFLICT`). `mcp.test.js` never finished. Windows is not verified. |

Commit `05c95de` replaces the minimal `PATH` with an empty directory and makes the
SSH agent fixture fail fast with per-step diagnostics; both files pass locally.
CI results for that commit are not part of this record.

## 2.0.0: OS credential storage, SFTP on node-ssh, GitHub deployers (2026-12-14)

Run on macOS 27.2.1 ARM64 with Node 24.24.0 and npm 11.21.3, GitHub CLI 2.107.0
installed. The repository's own commands were used:

| Command | Observed result |
| --- | --- |
| `make build` | Bundle rebuilt (1,949,560 bytes, 42 bundled licenses, including node-ssh and its dependencies); 22 tool schemas and `SOURCE-MANIFEST.json` regenerated |
| `make check` (`npm run check`) | Exit 0: typecheck, **203 tests: 196 passed, 0 failed, 7 skipped**, bundle/licenses match a fresh build, plugin and portable schemas pass, 6 host package files match, 22 tool schemas match |
| `npm run manifest:check` | Every recorded file matches its SHA-256 |
| `make dist` | Exit 0; `.build/remote-plugin-2.0.0.zip` with 21 files, no credential, vault or test files; the runtime reports `Remote MCP 2.0.0` |
| `npm audit` and `npm audit --omit=dev` | 0 vulnerabilities |
| `node dist/remote.mjs doctor` (throwaway home) | Keychain `available`, `gh` 2.107.0 found and logged in for github.com; a release remote reported with its tag and draft creation; `privateKeyPath` remotes reported as `present` and, for an absent `~/` path, `missing`; no secret values or key material |

The seven skips: Windows DPAPI round trip, two Windows private-storage ACL cases
and the Windows `privateKeyPath` ACL case (need Windows), the Linux Secret Service
round trip (opt-in, needs an unlocked keyring), and two case-sensitivity cases
(this filesystem is case-insensitive).

What was exercised for real on this machine, as opposed to through fakes:

| Area | Real execution | Deterministic fakes |
| --- | --- | --- |
| macOS Keychain | Store, read, missing-item and removal through `/usr/bin/security` in a throwaway keychain file that never joined the user's search list | Exit-code mapping (locked, missing, duplicate, timeout/prompt), argument and environment checks |
| Windows DPAPI | **Not run** (no Windows host) | PowerShell invocation, stdin-only data, key-file handling |
| Linux Secret Service | **Not run** (opt-in test; no Linux session) | `secret-tool` arguments, stdin, missing bus, locked collection, conflicts |
| Vault | Real files, locks, permissions, AES-256-GCM, tamper/swap/foreign-key detection | In-memory and file-backed test key protectors (test-only backend names) |
| SFTP over node-ssh | node-ssh 14.0.0 against a real loopback SSH server: SSH agent protocol over a Unix socket, password, wrong agent key, wrong password, wrong host pin; the distributed bundle with `privateKeyPath`; real key files with POSIX permission, link and size rules; wrong-passphrase and non-key input failing before any TCP connection | Session seam for method selection, Pageant on Windows, rejection mapping, key-buffer wiping |
| `privateKeyPath` on Windows | **Not run** (no Windows host) | Windows path forms and UNC refusal through `path.win32` |
| GitHub CLI | Controlled `gh` executables run through the real helper runner (arguments, stdin bodies, environment, working directory, deadline, output limit, cancellation); discovery and trust on the real filesystem: restricted `PATH`, links resolved to their targets, dangling links, directories, missing execute bits, world-writable parents, sticky directories; the real installed `gh` resolves to its Homebrew Cellar path | `gh api --include` runner backed by the same fake GitHub models as the HTTP tests |
| GitHub branch deployer | — | Same fake Git database for both transports: identical requests and results, auth, version, rate-limit, uncertain-update and Enterprise cases |
| GitHub release deployer | Node's `fetch` with `redirect: "manual"` against a loopback server (the 302 and `Location` are exposed; the follow-up request carries no token); `gh api` with an absolute URL, binary stdin and a redirect against a loopback server with an empty `GH_CONFIG_DIR` | Fake release service for both transports: identical requests and results, draft lookup, creation, create-only uploads, staged replacement, recheck conflicts, uncertain renames, digest and redirect checks, GitHub Enterprise Server upload root; mutation checks confirmed the conflict, recheck, uncertainty, digest and staging-name tests fail when their guard is removed |
| CLI subprocesses that store credentials | Real CLI code through a test-only entry with a file-backed test key protector | The distributed bundle never writes to this machine's Keychain during tests |

No live GitHub account, GitHub login, AWS account, FTP or SSH server outside the
loopback fixtures was contacted, and no release or asset was created. That `gh`
attaches its login to `uploads.github.com` (and to no storage host) follows GitHub
CLI's documented host handling and was not observed against GitHub itself.
`.github/workflows/ci.yml` defines the same `npm run check` on Ubuntu, macOS and
Windows; its results are not part of this record. Its first Windows run is the
first execution of the DPAPI and Windows ACL tests.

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

See [release procedure](releasing.md) for publication and real-host smoke checks.
