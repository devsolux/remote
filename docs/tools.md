# Tool contracts

Remote MCP 2.4.0 exposes 22 tools. Inputs are strict objects. Unknown fields, invalid types, and schema
limits are rejected. The MCP registry returns successful values both as text and
as `structuredContent` with this envelope:

```json
{"ok":true,"data":{"path":"/approved/file.txt","text":"example"}}
```

Domain errors return `isError: true` with a text JSON envelope:

```json
{"ok":false,"error":{"code":"CONFLICT","message":"The file changed. Read it again before editing."}}
```

Error results intentionally omit `structuredContent` so clients do not validate
them against the success-only output schema. Input-schema/unknown-tool errors use
the SDK's MCP validation format. Internal stack traces are not returned.

## Status and read tools

| Tool | Input | Result |
| --- | --- | --- |
| `get_config` | `{}` | Product/version, configured state, config/data-directory paths, roots, write/exec flags, local/sync limits, project names and provider types; no credentials |
| `read_file` | `path`; optional `offset=0`, `length=200` (1–2,000) | Canonical `path`, `text`, full-file `sha256`, `bytes`, `total_lines`, `offset`, `lines_returned`, `truncated` |
| `read_multiple_files` | `paths` (1–10) | `files` with per-file read results/errors and shared `truncated` flag |
| `get_file_info` | `path` | `path`, `type`, `bytes`, `modified_at`, permission `mode` |
| `list_directory` | `path`; optional `depth=1` (1–10), `limit=200` (1–1,000) | Entries with paths, types and depth; `examined`, `truncated`, optional `stop_reason` |
| `search_files` | `path`, literal `pattern` (1–1,000 chars); optional `search_type="content"`, `ignore_case=false`, `max_results=100` (1–200) | Matches, `skipped_files`, `examined`, `truncated`, optional `stop_reason` |

Paths are at most 4,096 characters and contain no NUL. Reads support UTF-8 text,
including BOM and CRLF, but reject invalid encodings and binary control bytes.
`maxFileBytes` bounds the entire file even when requesting a small line slice.
`sha256` always identifies the complete exact file bytes, not the returned slice.

Read offsets are zero-based lines. A trailing newline represents a final empty
split line. With line-limit truncation, `next_offset` points to the next line.
With byte-budget truncation, a line can be partial: `stop_reason` is `output_limit`
and `next_offset` is omitted. Increase the operator's output budget or use a
narrower slice; do not assume a byte-truncated response is the whole file.

Traversal uses sorted entries, does not follow symlinks, and is bounded by
10,000 examined entries and a cooperative 5-second deadline. `search_type: "files"`
matches relative file paths; `"content"` matches individual lines and returns
one-based line numbers and bounded previews. Regex syntax is ordinary literal
text. Binary, oversized, inaccessible, or changed files are counted as skipped
where applicable. A truncated scan is never represented as exhaustive.

## Mutation tools

All local mutations require `allowWrite: true`; they reject private application
data, runtime files, and approved roots themselves. Private application data is
also denied to read/search/metadata tools. Mutation tools also refuse files that
run commands without anyone running project code: anything inside `.git`,
`.mcp.json`, `.claude/settings.json`, `.claude/settings.local.json`, `.claude/hooks/`,
and `.codex/config.toml` (compared case-insensitively). Edit those manually.
Ordinary project files such as scripts, CI workflows, and editor tasks stay writable.
New files take the server process umask; replacements keep the existing mode.

| Tool | Input | Guarantees/result |
| --- | --- | --- |
| `write_file` | `path`, `content`; optional `expected_hash` | Without a hash, creates only; with hash, replaces matching content; returns `path`, `bytes`, `sha256`, `created` |
| `edit_block` | `path`, nonempty `old_text`, `new_text`, `expected_hash`; optional `expected_replacements=1` (1–1,000) | Exact nonoverlapping replacement; returns write result plus `replacements` |
| `create_directory` | `path` | Creates missing directories under an approved root; returns path/type |
| `move_file` | `source`, `destination` | Moves a regular file on the same filesystem to an absent destination; returns source/destination/moved |

Hashes are lowercase 64-character SHA-256 hex. New/edited file content must fit
`maxFileBytes`. There is no implicit parent-directory creation for file writes;
use `create_directory` first. Moving symlink entries and directories is unsupported.
There is no delete tool, append mode, fuzzy edit, PDF conversion, or URL fetch.

## Projects, remote files, and synchronization

Every remote operation selects an explicit configured `project`; there is no
active-project setter. Names are bounded ASCII identifiers. Connection endpoints,
credentials, local project roots, and permissions are operator configuration,
not arbitrary remote-tool arguments. There is no remote-admin, credential,
migration, diagnostics or GitHub CLI tool: those are operator CLI commands, and the
internal `gh` runner used by GitHub remotes is not reachable through MCP.

| Tool | Input | Result |
| --- | --- | --- |
| `project_list` | `{}` | `projects` with `name`, `local_path`, remote name, provider, `pull_allowed`, `push_allowed`; no provider connection |
| `project_status` | `project`; optional `offset=0`, `limit=200` (1–1,000) | Counts by status, paginated `files`, `baseline_reset`, provider capabilities, `deletions_propagated: false` |
| `remote_list` | `project`; optional `offset=0`, `limit=200` (1–1,000) | Provider, repository revision when available, paginated paths/sizes/revisions after exclusions |
| `remote_read_file` | `project`, relative POSIX `path`; optional line `offset=0`, `length=200` (1–2,000) | Text, complete byte size/SHA-256, provider revision, line counts, truncation and optional next offset |
| `sync_plan` | `project`, `direction: "push"` or `"pull"`; optional `overwrite_conflicts=false`, nonblank `message` | Plan ID/expiry, apply eligibility, counts/bytes, `baseline_reset`, provider capabilities, first page of changes/conflicts/skipped paths |
| `sync_plan_details` | `plan_id`; optional `offset=0`, `limit=200` (1–1,000) | Another page of the retained plan; no new network scan |
| `sync_apply` | `plan_id` | Project/direction, completed paths (bounded by `maxOutputBytes`; `completed_paths_truncated` when shortened) and `files_changed` count, baseline-saved and `baseline_reset` state, optional remote revision, skipped count, batch-atomicity flag; never deletions |

Paged results contain `items`, `total`, `offset`, and `next_offset` when another
page remains. Both item count and output-byte limits apply. Status and planning
read bounded remote file contents to compute hashes, so they incur provider
requests and data transfer without writing project files.

Remote previews require valid UTF-8 without binary controls; synchronization can
transfer binary files. Remote previews return whole lines within the output
budget and reject a single line that cannot fit. Their `sha256` covers all raw
bytes; provider `revision` is a separate opaque concurrency token. Unsafe,
excluded, ambiguous, or nonportable paths are denied.

`project_status` classifies files as `synced`, `local_only`, `remote_only`,
`local_modified`, `remote_modified`, `local_deleted`, `remote_deleted`,
`conflict`, or `private_key` (reported by path only; see [sync semantics](sync.md)).
Each comparison includes path/status and available local/remote hash,
size, and revision metadata. See [sync semantics](sync.md) for deletion handling
and first comparisons without a baseline.

Push preview/apply requires project `allowPush: true`. Pull preview/apply requires
global `allowWrite: true` and project `allowPull` not false. Status and remote reads
do not require mutation grants. `sync_apply` does not require `allowExec`: its
open-world annotation describes provider writes, not local program execution.

A plan returns `plan_id`, `project`, `direction`, `expires_at`, `can_apply`,
`change_count`, `conflict_count`, `overwrite_count`, `skipped_count`,
`transfer_bytes`, `capabilities`, `entries`, and `next_step`. Change entries have
`kind: "change"`, `path`, `action` (`create`/`update`), bytes, source/target hashes,
and `resolves_conflict`. Conflict/skipped entries identify blocked or omitted paths.

Plans expire after ten minutes, are session-local and single-use, and are bounded
to 16 retained plans. Inspect every page before applying. Apply invalidates the
ID even on failure, rechecks local/remote content, rules, and baseline, and refuses
stale state or a remote whose authenticated identity or transport changed since
the preview. `overwrite_conflicts` deliberately chooses an existing source version
over conflicting target edits; it never authorizes deletion.

Capabilities distinguish `conditionalWrites` from `atomicBatch`. FTP/SFTP support
neither; S3 supports conditional object writes without atomic batches; GitHub
publishes one branch tree but cannot guarantee exact expected-head CAS against
force-rewinds. Local pulls are per-file. Errors may follow partial completion;
completed transfers are not rolled back.

## Process tools

All process tools require `allowExec: true`. Programs run with full OS-user
authority, inherit the server environment, and are not sandboxed by roots.

| Tool | Input | Result/limits |
| --- | --- | --- |
| `start_process` | `command`, optional `args=[]`, `cwd` (first root by default), `timeout_ms` | Immediately returns owned session snapshot after spawn; 1,000 ms minimum timeout up to configured lifetime ceiling |
| `read_process_output` | `session_id`, optional `offset=0`, `wait_ms=0` (0–1,000) | Bounded output snapshot; offset cannot exceed output produced so far |
| `interact_with_process` | `session_id`, `input`, optional `close_stdin=false` | Writes exact stdin text; input max 64 KiB; delivery may have occurred if cancellation/timeout races writing |
| `terminate_process` | `session_id` | Requests termination and waits up to 1 second; inspect returned status and poll if still terminating |
| `list_sessions` | `{}` | Metadata for retained owned sessions, no output buffers |

`command` is an executable, not shell syntax. Arguments are literal, at most
128 items, 8,192 UTF-8 bytes each, and 64 KiB combined. The server passes no
model-controlled env overrides. A shell can only run if explicitly named as the
executable after execution has been enabled by the operator.

A snapshot contains `session_id`, `status`, `command`, `cwd`, `started_at`,
`finished_at`, `exit_code`, `signal`, `termination_reason`, and:

- `output`: combined stdout/stderr in observed arrival order.
- `output_offset`: absolute UTF-8 byte offset of the first returned character.
- `next_offset`: cursor to use for the next poll.
- `dropped_bytes`: requested prefix no longer available (or skipped to a valid UTF-8 boundary).

Session states are `starting`, `running`, `terminating`, `exited`, or `failed`.
Termination reasons include `timeout`, `terminated`, `cancelled`, `shutdown`, and
`spawn_failed`. The service retains at most `maxProcesses` completed sessions in
addition to active ones. Old/unknown UUIDs return `NOT_FOUND`. No PID-selection API
is exposed. Outputs and sessions are not persisted.

## Domain error codes

`INVALID_CONFIG`, `INVALID_ARGUMENT`, `ACCESS_DENIED`, `NOT_FOUND`, `CONFLICT`,
`LIMIT_EXCEEDED`, `NOT_SUPPORTED`, `PROCESS_ERROR`, `CANCELLED`, `IO_ERROR`, and
`INTERNAL_ERROR` distinguish policy, state, resource, and execution failures.
Cancellation does not roll back an operation that already committed. Consult the
returned state before retrying a non-idempotent action.

Sync errors can include `error.progress` with `completed_paths`, optional
`uncertain_path`, and `baseline_saved`. A missing confirmation can mean an
in-flight transfer succeeded. Inspect `project_status` and create a new plan
before retrying. Provider error text and secrets are not returned to the model.
