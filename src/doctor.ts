import { createHash } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateConfigDocument, type ConfigDocument } from './config.js';
import { RemoteError } from './errors.js';
import { readPrivateJson, type CredentialStore, type ProfilePaths } from './profile-store.js';
import { resolvePrivateKeyPath } from './remote/ssh-key-path.js';
import {
  githubCliAuthStatus, githubCliHost, githubCliVersion, locateGithubCli, MINIMUM_GH_VERSION, type GithubCliPolicy, type GithubHost,
} from './remote/github-cli.js';
import metadata from '../package.json' with { type: 'json' };

type Json = Record<string, unknown>;

function message(error: unknown): string {
  return error instanceof RemoteError ? error.message : 'The check failed; no internal details are exposed.';
}

async function exists(file: string): Promise<boolean> { return Boolean(await lstat(file).catch(() => undefined)); }

/** REMOTE_MCP_ROOTS as the server would read it; malformed values contribute nothing (the server refuses to start). */
function environmentRoots(env: NodeJS.ProcessEnv): string[] {
  try {
    const value: unknown = JSON.parse(env.REMOTE_MCP_ROOTS ?? '[]');
    return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && path.isAbsolute(item)) : [];
  } catch { return []; }
}

/**
 * Operator diagnostics. Reports states, versions and names only: never credential values, tokens, keys or provider
 * responses. Checking GitHub CLI authentication contacts the configured GitHub hosts; nothing else uses the network.
 */
export async function runDoctor(locations: ProfilePaths, options: { store: CredentialStore; env: NodeJS.ProcessEnv; cli?: Partial<GithubCliPolicy> }): Promise<Json> {
  const problems: string[] = [];
  const major = Number(process.versions.node.split('.')[0]);
  const runtime = { node: process.version, supported: major >= 24, platform: process.platform, arch: process.arch, os_release: os.release() };
  if (!runtime.supported) problems.push('Node.js 24 or newer is required.');

  const entry = fileURLToPath(import.meta.url);
  const installation: Json = { entry };
  try {
    installation.sha256 = createHash('sha256').update(await readFile(entry)).digest('hex');
    installation.third_party_licenses_present = await exists(path.join(path.dirname(entry), 'THIRD_PARTY_LICENSES.txt'));
  } catch { installation.readable = false; problems.push('The running program file could not be read for integrity reporting.'); }

  let config: ConfigDocument | undefined;
  const configuration: Json = { file: locations.configFile, data_directory: locations.dataDirectory };
  try {
    const raw = await readPrivateJson(locations.configFile, 65_536);
    if (raw === undefined) configuration.state = 'absent';
    else {
      config = await validateConfigDocument(raw, locations.dataDirectory);
      Object.assign(configuration, { state: 'valid', remotes: Object.keys(config.remotes ?? {}).length, projects: Object.keys(config.projects ?? {}).length });
    }
  } catch (error) {
    Object.assign(configuration, { state: 'invalid', error: message(error) });
    problems.push(`Configuration: ${message(error)}`);
  }

  const status = await options.store.status();
  let saved: readonly { name: string; type: string }[] = [];
  try { saved = await options.store.list(); } catch { /* status already reports an unreadable vault */ }
  const credentialStore = { ...status, credentials: saved };
  if (status.backend.state !== 'available') problems.push(`Secure credential store (${status.backend.backend}) is ${status.backend.state}: ${status.backend.detail}`);
  if (status.vault_key !== 'available' && status.vault_key !== 'not_created') problems.push(`Credential vault key is ${status.vault_key}.${status.detail ? ` ${status.detail}` : ''}`);

  const remotes = Object.entries(config?.remotes ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en'));
  // The same untrusted locations the server uses: configured and environment roots, projects, and private storage.
  const untrustedDirectories = [...new Set([...(config?.roots ?? []), ...environmentRoots(options.env), ...Object.values(config?.projects ?? {}).map(project => project.localPath), locations.dataDirectory])];
  // Without a valid configuration the approved roots are unknown, so gh is located but never executed.
  const mayRunGh = configuration.state !== 'invalid';
  const policy: GithubCliPolicy = { untrustedDirectories, env: options.env, ...(config?.githubCliPath ? { configuredPath: config.githubCliPath } : {}), ...options.cli };
  const githubCli: Json = { minimum_version: MINIMUM_GH_VERSION };
  let executable: string | undefined;
  try {
    const location = await locateGithubCli(policy);
    githubCli.state = location.state;
    if (location.state === 'found') {
      executable = location.executable;
      Object.assign(githubCli, { executable, source: location.source });
      if (!mayRunGh) { githubCli.version = 'not checked: the configuration is invalid, so approved roots are unknown'; executable = undefined; }
      else {
        try { githubCli.version = await githubCliVersion(executable, policy); }
        catch (error) { githubCli.state = 'unusable'; githubCli.error = message(error); executable = undefined; problems.push(`GitHub CLI: ${message(error)}`); }
      }
    }
  } catch (error) { githubCli.state = 'refused'; githubCli.error = message(error); problems.push(`GitHub CLI: ${message(error)}`); }

  const hosts = new Map<string, GithubHost>();
  const remoteReports = [];
  for (const [name, remote] of remotes) {
    const report: Json = { name, type: remote.type };
    const credential = remote.credential;
    if (credential !== undefined) {
      const match = saved.find(item => item.name === credential);
      report.credential = credential;
      report.credential_state = match === undefined ? 'missing' : match.type === remote.type ? 'present' : 'type_mismatch';
      if (report.credential_state !== 'present') problems.push(`Remote ${name}: credential ${credential} is ${String(report.credential_state).replace('_', ' ')}.`);
    }
    if (remote.type === 'sftp') {
      report.auth = remote.auth ?? 'credential';
      if (remote.auth === 'agent') {
        const socket = remote.agentSocket ?? (process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : options.env.SSH_AUTH_SOCK);
        report.agent = socket === undefined ? 'not_configured' : socket === 'pageant' ? 'pageant'
          : process.platform === 'win32' ? 'named_pipe' : (await lstat(socket).catch(() => undefined))?.isSocket() ? 'socket_present' : 'socket_missing';
        if (report.agent === 'not_configured' || report.agent === 'socket_missing') problems.push(`Remote ${name}: no SSH agent socket is available to this process.`);
      }
      if (remote.auth === 'privateKeyPath' && remote.privateKeyPath !== undefined) {
        let file: string | undefined;
        try { file = resolvePrivateKeyPath(remote.privateKeyPath); } catch (error) { report.private_key_file = 'invalid_path'; problems.push(`Remote ${name}: ${message(error)}`); }
        if (file !== undefined) {
          const info = await lstat(file).catch(() => undefined);
          report.private_key_path = file;
          report.private_key_file = !info ? 'missing' : info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 ? 'not_regular_file'
            : process.platform !== 'win32' && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0) ? 'permissions_too_open' : 'present';
          if (report.private_key_file !== 'present') problems.push(`Remote ${name}: private key file is ${String(report.private_key_file).replaceAll('_', ' ')}.`);
        }
      }
    }
    if (remote.type === 's3' && remote.awsProfile !== undefined) report.aws_profile = remote.awsProfile;
    if (remote.type === 'github') {
      const mode = remote.transport ?? 'auto';
      const host = githubCliHost(new URL(remote.apiUrl ?? 'https://api.github.com/'));
      let transport: string;
      if (mode === 'api' || host === undefined) transport = 'api';
      else if (githubCli.state === 'found' || githubCli.state === 'unusable' || githubCli.state === 'refused') transport = 'cli';
      else transport = mode === 'cli' ? 'unavailable' : 'api';
      report.transport = transport;
      // Nonsecret deployment target: the branch, or the release tag and whether Remote MCP may create it.
      if (remote.deploy === 'release') Object.assign(report, { deploy: 'release', tag: remote.tag, create_release: remote.createRelease === true, ...(remote.createRelease ? { new_release_draft: remote.draft ?? true } : {}) });
      else Object.assign(report, { deploy: 'branch', branch: remote.branch });
      if (transport === 'unavailable') problems.push(`Remote ${name}: requires GitHub CLI, which is not installed.`);
      if (transport === 'api' && credential === undefined) problems.push(`Remote ${name}: the HTTP API needs a token credential because GitHub CLI is not available.`);
      if (transport === 'cli' && host) {
        report.github_host = host.hostname;
        report.github_identity = credential === undefined ? 'gh login' : 'configured credential (passed to gh as an environment token)';
        if (credential === undefined) hosts.set(host.hostname, host);
      }
    }
    remoteReports.push(report);
  }

  if (executable !== undefined && hosts.size > 0) {
    const auth: Json[] = [];
    for (const host of hosts.values()) {
      try { await githubCliAuthStatus(executable, policy, host, undefined); auth.push({ hostname: host.hostname, state: 'authenticated' }); }
      catch (error) {
        auth.push({ hostname: host.hostname, state: 'not_authenticated', guidance: message(error) });
        problems.push(`GitHub CLI: ${message(error)}`);
      }
    }
    githubCli.auth = auth;
  } else githubCli.auth = 'not checked: no GitHub remote uses GitHub CLI login';

  const agentSocket = process.platform === 'win32' ? undefined : options.env.SSH_AUTH_SOCK;
  const sshAgent = process.platform === 'win32'
    ? { kind: 'Windows OpenSSH agent named pipe', default_pipe: '\\\\.\\pipe\\openssh-ssh-agent' }
    : { ssh_auth_sock: agentSocket === undefined ? 'not_set' : (await lstat(agentSocket).catch(() => undefined))?.isSocket() ? 'socket_present' : 'socket_missing' };

  return {
    name: 'Remote MCP', version: metadata.version, ok: problems.length === 0, problems,
    runtime, installation, configuration, credential_store: credentialStore, github_cli: githubCli, ssh_agent: sshAgent, remotes: remoteReports,
    privacy: 'No credential values, tokens, keys or provider responses are included. GitHub CLI authentication checks contact the configured GitHub hosts.',
  };
}
