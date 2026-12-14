import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { loadStartupConfig } from './config.js';
import { diagnostic, publicError, RemoteError } from './errors.js';
import { createServer, describeConfig, PRODUCT_NAME, VERSION } from './server.js';
import { runAdminCommand } from './admin-cli.js';
import type { KeyProtector } from './secure-store.js';
import { runSyncCommand } from './sync-cli.js';

export interface CliOptions {
  /** In-process test seam only. The published entry point never passes one, so the OS store is always used. */
  readonly protector?: KeyProtector;
}

/** The complete command-line program: operator commands, one-shot sync commands, or the stdio MCP server. */
export async function runCli(argv: readonly string[], options: CliOptions = {}): Promise<void> {
  if (Number(process.versions.node.split('.')[0]) < 24) {
    throw new RemoteError('NOT_SUPPORTED', 'Remote MCP requires Node.js 24 or newer.');
  }
  // Global options precede the subcommand; its parser owns the remaining arguments.
  let commandIndex = argv.length;
  for (let index = 0; index < argv.length; index++) {
    const value = argv[index]!;
    if (value === '--config') { index++; continue; }
    if (!value.startsWith('-')) { commandIndex = index; break; }
  }
  const { values } = parseArgs({
    args: argv.slice(0, commandIndex),
    options: { help: { type: 'boolean', short: 'h' }, version: { type: 'boolean', short: 'v' },
      config: { type: 'string' }, 'check-config': { type: 'boolean' } },
    allowPositionals: false,
  });
  if (values.version) { process.stdout.write(`${PRODUCT_NAME} ${VERSION}\n`); return; }
  if (values.help) {
    process.stdout.write(`${PRODUCT_NAME} ${VERSION}

Usage: remote-mcp [--config /absolute/private/config.json] [COMMAND]

Without a command, starts one MCP server over stdio. Diagnostics go to stderr.
Global options precede commands.
  --config FILE   Load an operator-owned configuration file (absolute path).
  --check-config  Print effective configuration and exit without starting MCP.
  --version      Print the version.
  --help         Show this help.

Commands:
  init [--allow-write]               Create private configuration (no overwrite).
  remote add NAME                   Read a connection definition from JSON stdin.
  remote list                       List saved connection definitions.
  credential set NAME               Read a credential from JSON stdin (never args) and
                                    store it encrypted under an OS-protected key.
  credential list                   List names and types, without secrets.
  credential remove NAME            Remove one saved credential.
  doctor                            Report runtime, credential-store, GitHub CLI and
                                    SSH-agent diagnostics without printing secrets.
  project add NAME --local ABSOLUTE_DIR --remote NAME [--allow-push]
  project list                      List named projects.
  status PROJECT [--offset N] [--limit N]
  push PROJECT [--apply] [--overwrite-conflicts] [--message TEXT]
  pull PROJECT [--apply] [--overwrite-conflicts]

push and pull preview by default. --apply creates a fresh preview, rechecks it,
then transfers files. No automatic deletions. --overwrite-conflicts explicitly
chooses the source over conflicting target edits. GitHub pushes create a commit.

Default directory: ~/.devsolux/remote (Windows: %USERPROFILE%\\.devsolux\\remote)
Files: config.json, credentials.vault.json, state/<project>/baseline.json
Credential values are encrypted with a key held by the OS: macOS Keychain,
the Secret Service (Linux), or DPAPI (Windows). There is no plaintext fallback.
REMOTE_MCP_HOME may select another private directory. An explicit --config
keeps credentials and state in the same private parent directory.
Connections: FTP/FTPS, SFTP (credential, SSH agent or identity file), S3-compatible
storage, GitHub (GitHub CLI when installed, otherwise the HTTP API).
Absent configuration grants no filesystem, remote, or execution access.
See README.md and docs/configuration.md for permissions, limits and examples.
`);
    return;
  }
  const command = argv.slice(commandIndex);
  if (command.length > 0 && values['check-config']) throw new RemoteError('INVALID_ARGUMENT', '--check-config cannot be combined with a command.');
  const configOptions = values.config !== undefined ? { configPath: values.config } : {};
  const injected = options.protector === undefined ? {} : { protector: options.protector };
  if (await runAdminCommand(command, { ...configOptions, ...injected })) return;
  const config = await loadStartupConfig(process.env, configOptions);
  if (values['check-config']) { process.stdout.write(`${JSON.stringify(describeConfig(config), null, 2)}\n`); return; }
  if (await runSyncCommand(command, config, injected)) return;
  if (command.length > 0) throw new RemoteError('INVALID_ARGUMENT', 'Unknown command. Run remote-mcp --help for usage.');

  const runtime = createServer(config, injected);
  const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: config.maxFileBytes * 6 + 262_144 });
  let closing: Promise<void> | undefined;
  let transportFailed = false;
  function close(code: number): Promise<void> {
    // An orderly signal or stdin end that follows a failure never downgrades its exit code.
    process.exitCode = Math.max(Number(process.exitCode ?? 0), code);
    if (!closing) closing = (async () => {
      await runtime.close();
      await runtime.server.close();
    })();
    return closing;
  }
  function fail(error: unknown): void {
    const safe = publicError(error);
    process.stderr.write(`${PRODUCT_NAME}: ${safe.code}: ${safe.message}${safe.code === 'INTERNAL_ERROR' ? ` (${diagnostic(error)})` : ''}\n`);
    void close(1).catch(() => { process.exitCode = 1; });
  }
  process.once('SIGINT', () => { void close(0).catch(fail); });
  process.once('SIGTERM', () => { void close(0).catch(fail); });
  process.stdin.once('end', () => { void close(0).catch(fail); });
  process.stdin.once('error', fail);
  process.stdout.once('error', fail);
  process.once('uncaughtException', fail);
  process.once('unhandledRejection', fail);
  runtime.server.server.onclose = () => { void close(transportFailed ? 1 : 0).catch(fail); };
  runtime.server.server.onerror = error => {
    // The SDK closes the transport after an oversized message; that shutdown is a failure, not an orderly exit.
    if (error instanceof Error && error.message.startsWith('ReadBuffer exceeded maximum size')) transportFailed = true;
    process.stderr.write(`${PRODUCT_NAME}: invalid MCP message or transport error (${diagnostic(error)}).\n`);
  };
  await runtime.server.connect(transport);
}

/** Reports a failure on stderr only: stdout belongs to the MCP protocol or to command JSON. */
export function reportCliFailure(error: unknown): void {
  const safe = publicError(error);
  process.stderr.write(`${PRODUCT_NAME}: ${safe.code}: ${safe.message}${safe.code === 'INTERNAL_ERROR' ? ` (${diagnostic(error)})` : ''}\n`);
  if (safe.progress) process.stderr.write(`${JSON.stringify({ progress: safe.progress })}\n`);
  process.exitCode = 1;
}
