# Synchronization

Remote MCP synchronizes a named local project with one configured remote root,
object prefix, GitHub repository prefix, or GitHub release. It compares exact-byte SHA-256 hashes
against the last successful baseline. It does not run a background watcher or
choose a global active project.

## Daily command-line workflow

```bash
node plugin/dist/remote.mjs project list
node plugin/dist/remote.mjs status website
node plugin/dist/remote.mjs pull website
node plugin/dist/remote.mjs pull website --apply
node plugin/dist/remote.mjs push website
node plugin/dist/remote.mjs push website --apply --message "Update website content"
```

Use another project name for another connection/workspace:

```bash
node plugin/dist/remote.mjs status assets
node plugin/dist/remote.mjs push assets
node plugin/dist/remote.mjs status staging
node plugin/dist/remote.mjs pull staging
```

`status` compares without writing or saving a baseline. `push` and `pull` produce
previews by default. `--apply` creates and prints a fresh plan in the same process,
rechecks it, and transfers immediately; there is no interactive approval pause.
A previous CLI preview is informational and cannot be passed to a later process.
Read the newly printed plan as well as the earlier preview when automating work.

Push/pull print every bounded result page as a sequence of JSON objects. With
`--apply`, a final object has `event: "applied"`. Status is paginated:

```bash
node plugin/dist/remote.mjs status website --offset 0 --limit 200
```

Use the returned `files.next_offset` for another page. A status invocation performs
a fresh comparison, so its pages may reflect new changes if other writers are active.
CLI previews with unresolved conflicts exit with code 2; command failures exit
with code 1. A successful preview does not imply that files were transferred.

## MCP workflow

1. Call `project_list` and choose the project explicitly.
2. Use `project_status`, `remote_list`, or `remote_read_file` as needed.
3. Call `sync_plan` with `project` and `direction: "push"` or `"pull"`.
4. Inspect the changes, conflicts, skipped paths, bytes, and provider capabilities.
   Follow `entries.next_offset` using `sync_plan_details` until all pages are reviewed.
5. If acceptable and `can_apply` is true, call `sync_apply` with that `plan_id`.

Plans expire after ten minutes, are single-use even on failure, and live only in
the MCP server session that created them. At most 16 plans are retained; older
ones can be evicted. Restarting the host invalidates them. A fresh plan is required
when source files, target files, ignore rules, or baseline state change after preview.

Pull requires `allowWrite: true` and project `allowPull` not false. Push requires
project `allowPush: true`. These checks apply to previews too. Status and remote
reads remain available without a write grant. The installed runtime and private
application data remain protected regardless of a project's write permission.

## Understanding status

| Status | Meaning | Ordinary directional action |
| --- | --- | --- |
| `synced` | Both sides have the same bytes | None |
| `local_only` | Local file exists with no remote file and no baseline | Push creates remote file |
| `remote_only` | Remote file exists with no local file and no baseline | Pull creates local file |
| `local_modified` | Local changed; remote still matches baseline | Push updates remote |
| `remote_modified` | Remote changed; local still matches baseline | Pull updates local |
| `local_deleted` | Local is missing; remote still matches baseline | Report and skip; no remote deletion |
| `remote_deleted` | Remote is missing; local still matches baseline | Report and skip; no local deletion |
| `conflict` | Both differ, or a changed file conflicts with a deletion | Block the plan until resolved or explicitly overridden |
| `private_key` | The file on either side is a private key (see [exclusions](#exclusions-and-portable-files)) | Report by path and skip in both directions |

Changes in the opposite direction are skipped. **No deletion is propagated**,
and a recorded deletion is not automatically restored by ordinary push/pull.
Files removed on both sides eventually leave the baseline after a successful apply.
An empty directory is not a synchronized object, but local directories are checked
for file/directory and portable-name collisions before applying files.

### First synchronization

Without a baseline, equal files are `synced`. A file on only one side can be copied
in the appropriate direction. Different content at the same path on both sides is
a conflict because the application cannot infer which side is authoritative.

Resolve the files yourself, or explicitly choose a source version:

```bash
node plugin/dist/remote.mjs push website --overwrite-conflicts
node plugin/dist/remote.mjs push website --overwrite-conflicts --apply
```

For pull, the remote is the source. The flag affects paths classified as conflicts;
it is not a general force option and does not overwrite ordinary opposite-side
changes. A conflict with no source file remains unresolved because no deletion
operation is available. Preview entries mark deliberate overwrites with
`resolves_conflict: true` and summarize them in `overwrite_count`.

## Baseline state

A successful apply saves `~/.devsolux/remote/state/<project>/baseline.json`.
It stores a version, configuration binding, timestamp, and hashes; it does not
store file contents or credentials. A no-change apply can still establish a
baseline for already identical files.

State is private, bounded to 16 MiB, and atomically replaced after a successful
batch. Changes to a project's local directory or `exclude` patterns, or to its
remote's location and connection definition, cause `baseline_reset: true` in
`project_status`, `sync_plan`, and `sync_apply`, and comparison as an uninitialized
binding. Permission flags (`allowPush`, `allowPull`) and authentication settings
(the credential name, SFTP `auth`/`agentSocket`/`privateKeyPath`, GitHub `transport`,
S3 `awsProfile`) do not reset the baseline, because they do not change which files
the remote holds. Changing a GitHub remote's `deploy`, `branch`, `prefix` or `tag`
resets it. Do not move a baseline to another project,
edit its hashes to suppress conflicts, or delete it merely to bypass a failed plan.
If a baseline is missing, the conservative first-sync rules apply again.

## Exclusions and portable files

The same project filters apply to local and remote paths:

1. Mandatory exclusions for `.git`, `node_modules`, `.devsolux`, `.env`, `.env.*`,
   and Remote MCP temporary files, plus common credential files: `.npmrc`, `.netrc`,
   `_netrc`, `.git-credentials`, `.pgpass`, `.pypirc`, SSH private keys (`id_rsa`,
   `id_dsa`, `id_ecdsa`, `id_ed25519`, and their `_sk` variants), files ending in
   `.pem`, `.key`, `.ppk`, `.p12`, `.pfx`, `.jks`, `.keystore` or `.kdbx`, tool
   credential files (`.my.cnf`, `.s3cfg`, `.boto`, `.dockercfg`, `.terraformrc`,
   `terraform.rc`, `.vault-token`), anything inside `.aws/`, `.ssh/` or `.gnupg/`,
   Remote MCP vault files (`credentials.vault.json`, `vault.key.dpapi.json`), and,
   by their parent directory, GitHub CLI's `gh/hosts.yml`, Docker's
   `.docker/config.json` and kubectl's `.kube/config`. They match any directory
   level and letter case. Public keys such as `id_rsa.pub`, and files like
   `deploy/hosts.yml`, still sync.
   Files whose **contents** are a private key are kept out too, whatever their
   name: anything that starts (after an optional byte-order mark and whitespace)
   with a PEM `-----BEGIN … PRIVATE KEY-----` header (OpenSSH, PKCS#1/#8, EC, DSA,
   encrypted, PGP key blocks) or a PuTTY key header. Such a path is reported with
   status `private_key` by path only, is never transferred in either direction
   (even when the other side holds an ordinary file there), and
   `remote_read_file` refuses it. A key header quoted inside other text does not
   count.
2. The local project's root `.gitignore`.
3. The local project's root `.remoteignore`.
4. Operator `project.exclude` patterns.

Mandatory exclusions cannot be re-included, so they apply to push, pull,
`remote_list`, and `remote_read_file` alike. An `.npmrc` that holds only registry
settings is excluded too; recreate it on the other side deliberately. Other patterns use gitignore-style
syntax in the listed order and are case-sensitive. Nested `.gitignore` files are
not parsed. A root `.remoteignore` can contain, for example:

```gitignore
coverage/
dist/
*.log
private-backups/
```

Ignore files must be valid UTF-8 and no larger than 64 KiB. Root ignore files can
themselves be synchronized unless separately excluded; if a pull changes a rule
file, a subsequent comparison uses the new rules. Rules are fingerprinted, so a
change after preview invalidates that plan.

Synchronization preserves binary bytes. Text preview tools accept only valid
UTF-8 without binary control characters. Files must have portable relative POSIX
names: no absolute paths, parent traversal, backslashes, control characters,
Windows device names, alternate data streams, trailing dots/spaces, or reserved
characters. Case/NFC spelling collisions and file/parent-directory collisions are
rejected. These are common portability checks, not a guarantee that every target
OS/filesystem accepts every possible path length or Unicode spelling.

Local symlinks, hardlinked files, and special files are unsupported; exclude them
before syncing. GitHub symlinks and submodules are unsupported. Provider listings
with unsafe or ambiguous paths fail instead of being normalized into another path.
Some remote adapters must examine entries before applying project exclusions;
choose a narrow root or prefix if a remote container is much larger than the project.

Pull also refuses to write Git internals and files that make agent or MCP hosts
run commands (`.mcp.json`, `.claude/settings.json`, `.claude/settings.local.json`,
`.claude/hooks/`, `.codex/config.toml`, and the MCP server definitions of other
hosts: `.vscode/mcp.json`, `.cursor/mcp.json`, `.gemini/settings.json`). When the
remote contains such a path, the
pull preview fails with `ACCESS_DENIED` naming the rule: add the path to the
project's `exclude` list, or review the remote copy and apply it by hand. Pushing
these files is unaffected.

## Provider guarantees

| Destination | Conditional file writes | Atomic batch | Behavior and limit |
| --- | --- | --- | --- |
| FTP/FTPS | No | No | Upload to a temporary name, recheck target bytes, rename; race remains between check and rename |
| SFTP | No | No | Recheck plus rename; replacement requires `posix-rename@openssh.com`; no atomic compare-and-swap |
| S3-compatible | Yes, when the service honors preconditions | No | Conditional object PUT using ETag or create-only precondition; earlier objects can complete before a later failure |
| GitHub branch | No exact expected-head compare-and-swap | Yes for published branch tree | Build one commit, recheck head, then nonforce branch update |
| GitHub release | Create-only for new assets; replacements are rechecked, not compare-and-swap | No | Upload new assets under their names; upload a changed asset under a staging name, recheck and delete the previewed asset, rename the upload into place |
| Local pull | No cross-process compare-and-swap | No | Exclusive create or temporary-file replacement with final hash checks; writes occur one file at a time |

S3 ETags are opaque provider revisions, not content hashes; Remote MCP computes
its own SHA-256 for comparisons. Compatible services that reject required
preconditions do not receive an unconditional fallback request.

GitHub writes preserve existing regular-file/executable modes. The existing branch
is checked before publication and updated with `force: false`, which rejects ordinary
non-fast-forward competing updates. The API does not provide an exact expected-old-head
parameter. A concurrent force-rewind to an ancestor can therefore satisfy a later
nonforce update without being an exact compare-and-swap. Disable force pushes on
the target branch and avoid competing force writers. The adapter reports
`conditionalWrites: false` and `atomicBatch: true` to keep these distinct.

GitHub can leave unreachable blobs/trees/commits after a failed publication. When
the ref-update response is lost, the whole branch publication may be uncertain;
inspect current status before another push. Branch protections and required reviews
can reject direct updates even with a valid token.

Both GitHub transports (`gh api` when GitHub CLI is installed, the built-in HTTPS
client otherwise) issue the same Git database requests and give exactly these
guarantees. Rate-limited reads and blob/tree/commit creation are retried at most
twice, waiting no more than 30 seconds; the branch update itself is never retried,
by the same transport or another. An uncertain update is reported, and a fresh
status or preview reconciles it.

The GitHub release deployer (`"deploy": "release"`) treats the assets of one
release as a flat file list, with the asset id as each file's revision and the
release id as the listing revision: a release that was deleted, recreated or
appeared since the preview refuses the apply. Its push preview refuses nested or
unusual file names (`INVALID_ARGUMENT`), so exclude subfolders or sync the folder
that holds the assets. Uploads, deletions, renames and release creation are never
retried; asset downloads (pull and hashing) are checked against the listed size and
SHA-256 digest. A failed replacement after the previewed asset was deleted is
reported as `uncertain_path`, and the error names the staging asset that keeps the
new content. An interrupted apply can leave `remote-mcp-upload-*.tmp` assets; they
are hidden from listings and can be deleted in GitHub.

FTP's security boundary also depends on trustworthy server metadata and an
appropriately restricted account. Network adapters do not turn provider credentials
into stronger server-side permissions than the account actually has.

## Failures, concurrency, and limits

Before writing, apply checks that the remote connection has the same authenticated
identity and capabilities as the preview (the same token or saved credential, SSH
method, GitHub CLI account, or AWS profile, and the same GitHub transport). A
changed identity refuses the plan with `CONFLICT`; create a fresh plan. Apply then
compares the complete local/remote snapshots, ignore-rule fingerprint, and
baseline to the preview. Each transfer also verifies the source
hash. Provider preconditions or target hash checks add another guard at commit.
FTP, SFTP, and GitHub include directory paths, even when empty, in these checks
so a proposed file cannot replace an existing directory.
These checks do not create a distributed transaction across files or providers.

If a batch fails, completed transfers are not rolled back. Error progress can
include `completed_paths`, `uncertain_path`, and `baseline_saved`. If the path
list exceeds the output budget, `completed_paths_truncated` is true and
`files_changed` gives the full confirmed count. A successfully written file
followed by a failed baseline save is still a changed file. Re-run
status and make a new plan rather than replaying the old ID or assuming nothing
happened. Cancelled/network-interrupted FTP/SFTP operations can leave temporary
files; mandatory exclusions keep their names out of later synchronization.

Status/planning read included remote contents to hash them; this can consume
bandwidth and provider requests. Defaults are 2,000 files, 1 MiB per file,
64 MiB per snapshot/result, and a 60-second remote timeout. The timeout bounds each
complete status, preview, or apply, including every per-file read used for hashing;
exceeding it reports `IO_ERROR`, not `CANCELLED`. Scans, response pages,
private state, and plans are bounded. Remote files are read for hashing with up to
four concurrent requests after the listing has been checked against the limits. A
second apply for the same project, or for another project on the same FTP/SFTP
server, S3 bucket, GitHub branch or GitHub release, waits for the first one's lock for up to the
remote timeout plus five seconds, and then finds its preview stale if the first
apply changed what it compared. Use a smaller project or deliberate operator
limit changes when the bounded scan cannot complete. Cancellation is cooperative;
not every stalled OS/filesystem operation can be interrupted immediately.

Only deterministic protocol/transport doubles and local fixtures were used for
provider tests in this workspace (real loopback FTP/FTPS and SSH servers, an
in-process SSH agent, controlled `gh` executables). No live FTP, SFTP, S3, or GitHub
account was contacted for deployment testing. Verify your actual endpoint and permissions
with a small disposable project before production use.

## Primary references

- [S3 conditional writes](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html)
- [S3 PutObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_PutObject.html)
- [GitHub reference updates](https://docs.github.com/en/rest/git/refs)
- [GitHub trees](https://docs.github.com/en/rest/git/trees)
- [GitHub commits](https://docs.github.com/en/rest/git/commits)
- [GitHub releases](https://docs.github.com/en/rest/releases/releases) and [release assets](https://docs.github.com/en/rest/releases/assets)
- [node-ssh](https://node-ssh.com/)
- [ssh2 SFTP extension behavior](https://github.com/mscdex/ssh2/blob/master/SFTP.md)
