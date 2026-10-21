# Migration from the supplied archive

## What changed

The uploaded `remote.zip` was an incomplete Desktop Commander-derived snapshot.
Build configuration, required referenced scripts/dependencies, tests, and host
marketplace packaging were missing. Its remote-device integration depended on
an external vendor service whose backend was not included.

Remote MCP 1.0.0 replaces that implementation with a standalone runtime. It retains
local file/search/edit/process workflows and adds explicit named-project sync
through FTP/FTPS, SFTP, S3-compatible storage, and GitHub. These are direct file
provider connections, not a recreation of the old remote-computer account service.
Process tools execute locally; SFTP does not expose arbitrary SSH commands.

## Removed and replaced responsibilities

| Inherited area | Version 1.0.0 decision |
| --- | --- |
| Vendor relay/device authentication | Removed; operator-owned named provider connections and credentials |
| Vendor telemetry, rollouts, experiments, onboarding, feedback | Removed |
| Persistent raw tool/command history | Removed; private sync state stores baseline hashes, not tool logs |
| Browser/Chrome auto-download | Removed |
| Document-editor UI and PDF/DOCX/XLSX rendering | Removed; sync may transfer opaque document bytes within configured limits |
| Arbitrary URL reads inside file tools | Removed; network operations belong to configured providers |
| Fuzzy edits | Exact text, expected hash, and occurrence-count checks |
| Mutable config tool and command blacklist | Immutable startup policy and separate trusted admin CLI |
| Arbitrary OS PID control | Owned process session IDs only |
| Old installers and lifecycle hooks | Host manifests launch the included bundle |
| Unrelated skills/editor rules | Removed; MCP tool metadata describes the supported workflows |
| macOS ZIP metadata and obsolete source names | Excluded from the new release tree |

Historical vendor names appear only when explaining provenance. No inherited
executable modules or vendor endpoints are retained.

## New storage and configuration

Everything belongs under `~/.devsolux/remote` on all OS families:

- `config.json`: local permissions, provider definitions, named projects.
- `credentials.json`: separate typed plaintext secrets, protected by OS ownership,
  POSIX permissions or Windows ACLs.
- `state/<project>/baseline.json`: last successful sync comparison hashes.

No old config, credential, account, or device state is imported automatically.
The earlier `~/.config/remote-mcp` layout is not read. Create a new private home
explicitly rather than carrying forward broader permissions by accident. Existing
old-product files are not modified or removed by this runtime.

Use `node dist/remote.mjs init` or `init --allow-write`, then add nonsecret remote
definitions, stdin-only credentials, and existing local project directories.
Project directories automatically contribute approved local roots. There is no
active-project switch: each remote request selects a project. Restart the MCP
connection after configuration changes.

## Breaking tool contracts

- There are 22 tools, including project status, remote reads, and plan/apply sync.
- Default roots are empty; local writes, execution, and project push start disabled.
- `set_config_value` and credential-management MCP tools do not exist; `get_config`
  only reports effective policy. Admin commands are local operator actions.
- `write_file` creates only unless supplied with the existing `expected_hash`.
  Append mode is removed. `edit_block` is exact UTF-8 text replacement with hash
  and expected-occurrence checks.
- `search_files` is bounded and stateless. Prior search-session tools are removed.
- Process calls use `session_id`, not PID, and executable/argument arrays rather
  than implicit shell commands. Timeouts bound process lifetime.
- Remote changes are previews first. MCP plans last ten minutes in one session;
  apply consumes them. CLI `--apply` creates a fresh plan within that invocation.
- No sync deletion is propagated. Initial differences on both sides become
  conflicts; source preference must be explicit.
- Success results use `{ "ok": true, "data": { ... } }`. Sync failures may report
  completed/uncertain progress instead of implying a full rollback.

Read [tool contracts](tools.md), [configuration](configuration.md), and
[sync behavior](sync.md) before adapting custom clients or prompts.

## Adopt the prepared release

Install `remote@devsolux-remote` through the requested host marketplace after the
prepared repository is published. The exact commands remain in README. For setup
before publication, use the included `node dist/remote.mjs` directly.

Start with a disposable project and a provider account restricted to its intended
root/bucket/repository. Verify effective policy, one local read, remote status,
and a reviewed transfer. There are no live-provider deployment claims from this
workspace. Enable `allowExec` only after accepting its broader OS-user authority.
Keep the original upload separately if you need historical context; it is not a
second runtime inside the release archive.
