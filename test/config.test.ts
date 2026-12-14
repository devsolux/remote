import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { credentialLocations, loadConfig, loadStartupConfig, validateConfigDocument, validateRemoteDefinition } from '../src/config.js';
import { PathPolicy } from '../src/path-policy.js';
import { RemoteError } from '../src/errors.js';
import { resolveProfilePaths, writePrivateJson } from '../src/profile-store.js';

const fixtureRoot = fileURLToPath(new URL('../', import.meta.url));

test('missing policy grants no implicit access, and policy is immutable', async () => {
  const config = await loadConfig({}, process.cwd());
  assert.deepEqual(config.roots, []);
  assert.equal(config.allowWrite, false);
  assert.equal(config.allowExec, false);
  assert(Object.isFrozen(config));
  assert(Object.isFrozen(config.roots));
  assert(Object.isFrozen(config.remotes));
  assert(Object.isFrozen(config.projects));
  assert(config.dataDirectory.endsWith(path.join('.devsolux', 'remote')));
  assert(config.sensitivePaths.includes(config.dataDirectory));
  assert.equal(config.maxSyncFiles, 2_000);
  assert.equal(config.maxSyncBytes, 67_108_864);
  assert.equal(config.remoteTimeoutMs, 60_000);
});

test('malformed authority, unknown fields, and out-of-range limits fail closed', async () => {
  for (const env of [
    { REMOTE_MCP_ROOTS: '[]' }, { REMOTE_MCP_ROOTS: 'not-json' },
    { REMOTE_MCP_ROOTS: '["relative"]' }, { REMOTE_MCP_ALLOW_WRITE: 'yes' },
    { REMOTE_MCP_ALLOW_EXEC: '1' }, { REMOTE_MCP_ALLOW_EXC: 'true' },
    { REMOTE_MCP_MAX_FILE_BYTES: '-1' }, { REMOTE_MCP_MAX_PROCESSES: '3.5' },
    { REMOTE_MCP_MAX_OUTPUT_BYTES: '9007199254740992' },
    { REMOTE_MCP_MAX_SYNC_FILES: '0' }, { REMOTE_MCP_MAX_SYNC_FILES: '100001' },
    { REMOTE_MCP_MAX_SYNC_BYTES: '536870913' }, { REMOTE_MCP_REMOTE_TIMEOUT_MS: '999' },
    { REMOTE_MCP_HOME: 'relative' },
  ]) {
    await assert.rejects(loadConfig(env), (error: unknown) => error instanceof RemoteError && error.code === 'INVALID_CONFIG');
  }
});

test('stable operator config, explicit overrides, and protected paths', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-config-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'work');
  const installed = path.join(base, 'plugin');
  const configPath = path.join(base, '.devsolux', 'remote', 'config.json');
  await Promise.all([mkdir(workspace), mkdir(installed)]);

  const empty = await loadStartupConfig({}, { homeDir: base, installationRoot: installed });
  assert.deepEqual(empty.roots, []);
  assert.equal(empty.configFile, configPath);

  await writePrivateJson(configPath, { roots: [workspace], allowWrite: true, maxProcesses: 2 });
  const config = await loadStartupConfig({ REMOTE_MCP_ALLOW_WRITE: 'false' }, { homeDir: base, installationRoot: installed });
  assert.deepEqual(config.roots, [await realpath(workspace)]);
  assert.equal(config.allowWrite, false);
  assert.equal(config.maxProcesses, 2);
  assert(config.protectedPaths.includes(configPath));
  assert(config.protectedPaths.includes(await realpath(installed)));
  assert(config.protectedPaths.includes(path.dirname(configPath)));
  assert(config.sensitivePaths.includes(path.dirname(configPath)));

  await writeFile(configPath, JSON.stringify({ roots: [workspace], allowWrite: 'true' }));
  await assert.rejects(loadStartupConfig({ REMOTE_MCP_ALLOW_WRITE: 'false' }, { homeDir: base }), /must be a boolean/);
  await writeFile(configPath, JSON.stringify({ roots: [workspace], allowExecute: true }));
  await assert.rejects(loadStartupConfig({}, { homeDir: base }), /Unknown configuration/);
  await writeFile(configPath, JSON.stringify({ roots: [workspace], constructor: 1 }));
  await assert.rejects(loadStartupConfig({}, { homeDir: base }), /Unknown configuration/);
  await writeFile(configPath, '{');
  await assert.rejects(loadStartupConfig({}, { homeDir: base }), /valid JSON/);
  await assert.rejects(loadStartupConfig({}, { configPath: path.join(base, 'private', 'absent.json') }), /Cannot read/);
  await assert.rejects(loadStartupConfig({}, { configPath: 'relative.json' }), /absolute/);
});

test('home and explicit config locations are stable; nothing outside the home is read', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-home-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const elsewhere = path.join(base, '.config', 'remote', 'config.json');
  await mkdir(path.dirname(elsewhere), { recursive: true });
  await writeFile(elsewhere, JSON.stringify({ roots: [base], allowWrite: true, allowExec: true }));
  const fresh = await loadStartupConfig({}, { homeDir: base });
  assert.deepEqual(fresh.roots, []);
  assert.equal(fresh.allowWrite, false);
  assert.equal(fresh.allowExec, false);
  assert.equal(fresh.dataDirectory, path.join(base, '.devsolux', 'remote'));

  const custom = path.join(base, 'operator');
  await writePrivateJson(path.join(custom, 'policy.json'), { roots: [], maxSyncFiles: 10, maxSyncBytes: 4096, remoteTimeoutMs: 1000 });
  const explicit = await loadStartupConfig({}, { configPath: path.join(custom, 'policy.json') });
  assert.equal(explicit.dataDirectory, custom);
  assert.deepEqual(explicit.roots, []);
  assert.equal(explicit.maxSyncFiles, 10);
  assert.equal(explicit.maxSyncBytes, 4096);
  assert.equal(explicit.remoteTimeoutMs, 1000);
  const overridden = await loadStartupConfig({ REMOTE_MCP_HOME: custom, REMOTE_MCP_MAX_SYNC_FILES: '20' }, { configPath: path.join(custom, 'policy.json') });
  assert.equal(overridden.maxSyncFiles, 20);
  assert.throws(() => resolveProfilePaths({ REMOTE_MCP_HOME: custom, REMOTE_MCP_CONFIG: path.join(base, 'elsewhere', 'config.json') }), /inside REMOTE_MCP_HOME/);
  assert.equal(resolveProfilePaths({ REMOTE_MCP_HOME: custom }).configFile, path.join(custom, 'config.json'));
  assert.throws(() => resolveProfilePaths({}, { configPath: path.join(custom, 'credentials.vault.json') }), /reserved private storage name/);
});

test('project definitions approve canonical roots once and are deeply immutable', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-project-config-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = path.join(base, 'work');
  await mkdir(workspace);
  const dataDirectory = path.join(base, 'private');
  const configFile = path.join(dataDirectory, 'config.json');
  const remote = { type: 'github', owner: 'example', repo: 'project', branch: 'main', credential: 'github-test' };
  await writePrivateJson(configFile, {
    roots: [workspace], remotes: { origin: remote },
    projects: { primary: { localPath: workspace, remote: 'origin', exclude: ['node_modules/**', '*.tmp'] },
      duplicate: { localPath: path.join(workspace, '..', 'work'), remote: 'origin', allowPush: false } },
  });
  const config = await loadStartupConfig({ REMOTE_MCP_HOME: dataDirectory });
  assert.deepEqual(config.roots, [await realpath(workspace)]);
  assert.equal(config.projects.primary!.localPath, await realpath(workspace));
  assert(Object.isFrozen(config.projects.primary));
  assert(Object.isFrozen(config.projects.primary!.exclude));
  assert(Object.isFrozen(config.remotes.origin));
  assert.equal(config.allowWrite, false);
  assert.equal(config.allowExec, false);

  await writePrivateJson(configFile, { remotes: { origin: remote }, projects: { primary: { localPath: workspace, remote: 'origin' } } });
  const projectOnly = await loadStartupConfig({ REMOTE_MCP_HOME: dataDirectory });
  assert.deepEqual(projectOnly.roots, [await realpath(workspace)]);
  await assert.rejects(validateConfigDocument({ remotes: { origin: remote }, projects: { bad: { localPath: workspace, remote: 'missing' } } }, dataDirectory), /existing named remote/);
  await assert.rejects(validateConfigDocument({ remotes: { origin: remote }, projects: { bad: { localPath: dataDirectory, remote: 'origin' } } }, dataDirectory), /private Remote MCP home/);
  await assert.rejects(validateConfigDocument({ remotes: { origin: remote }, projects: { bad: { localPath: base, remote: 'origin' } } }, dataDirectory), /private Remote MCP home/);
  await assert.rejects(validateConfigDocument({ remotes: { origin: remote }, projects: { bad: { localPath: workspace, remote: 'origin', exclude: ['../secret'] } } }, dataDirectory), /relative POSIX/);
  await assert.rejects(validateConfigDocument({ remotes: { origin: remote }, projects: {
    app: { localPath: workspace, remote: 'origin' }, App: { localPath: workspace, remote: 'origin' },
  } }, dataDirectory), /must not differ only by case/);
});

test('provider definitions require explicit safe endpoints and credential references', () => {
  assert.equal(validateRemoteDefinition({ type: 'ftp', host: 'example.test', root: '/files', credential: 'ftp-one' }).type, 'ftp');
  const fingerprint = `SHA256:${Buffer.alloc(32, 1).toString('base64')}`;
  assert.equal(validateRemoteDefinition({ type: 'sftp', host: 'example.test', root: '/', credential: 'ssh-one', hostKeySha256: fingerprint }).type, 'sftp');
  assert.equal(validateRemoteDefinition({ type: 's3', bucket: 'example-bucket', region: 'us-east-1', credential: 's3-one', prefix: 'public/' }).type, 's3');
  assert.equal(validateRemoteDefinition({ type: 'github', owner: 'example', repo: 'project', branch: 'main', credential: 'gh-one' }).type, 'github');
  for (const value of [
    { type: 'ftp', host: 'example.test', root: '/', credential: 'one', secure: false },
    { type: 'ftp', host: 'ftp://user:password@example.test', root: '/', credential: 'one' },
    { type: 'ftp', host: 'example.test', root: '/../escape', credential: 'one' },
    { type: 'ftp', host: 'example.test', root: '/', credential: 'one', password: 'never-in-config' },
    { type: 'sftp', host: 'example.test', root: '/', credential: 'one', hostKeySha256: 'trust-me' },
    { type: 's3', bucket: 'example', region: 'auto', endpoint: 'http://localhost:9000', credential: 'one' },
    { type: 's3', bucket: 'example', region: 'auto', endpoint: 'https://key:secret@example.test', credential: 'one' },
    { type: 's3', bucket: 'example', region: 'auto', prefix: '../secret', credential: 'one' },
    { type: 's3', bucket: 'UPPER_bucket', region: 'auto', credential: 'one' },
    { type: 's3', bucket: 'example', region: 'US_EAST_1', credential: 'one' },
    { type: 'github', owner: 'example', repo: 'project', branch: 'main', credential: 'one', token: 'never-in-config' },
    { type: 'github', owner: 'example', repo: 'project', branch: 'main', credential: 'one', apiUrl: 'https://example.test/api?token=secret' },
    { type: 'github', owner: 'example', repo: 'project', branch: '@', credential: 'one' },
    { type: 'github', owner: 'example', repo: 'project', branch: '-branch', credential: 'one' },
  ]) assert.throws(() => validateRemoteDefinition(value), (error: unknown) => error instanceof RemoteError && error.code === 'INVALID_CONFIG');
  assert.equal(validateRemoteDefinition({ type: 'ftp', host: 'localhost', root: '/', credential: 'one', secure: false, allowInsecure: true }).type, 'ftp');
});

test('a file cannot silently become a root', async t => {
  const base = await mkdtemp(path.join(fixtureRoot, 'remote-root-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const file = path.join(base, 'file.txt');
  await writeFile(file, 'content');
  await assert.rejects(loadConfig({ REMOTE_MCP_ROOTS: JSON.stringify([file]) }), /directory/);
});

test('authentication settings are explicit, exclusive and free of secrets', async () => {
  const fingerprint = `SHA256:${Buffer.alloc(32, 1).toString('base64')}`;
  const sftp = { type: 'sftp', host: 'example.test', root: '/', hostKeySha256: fingerprint };
  const absoluteKey = process.platform === 'win32' ? 'C:\\keys\\id_ed25519' : '/home/user/.ssh/id_ed25519';
  assert.equal(validateRemoteDefinition({ ...sftp, auth: 'agent', username: 'deploy' }).type, 'sftp');
  assert.equal(validateRemoteDefinition({ ...sftp, auth: 'agent', username: 'deploy', agentSocket: process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : '/run/user/1000/agent.sock' }).type, 'sftp');
  assert.equal(validateRemoteDefinition({ ...sftp, auth: 'privateKeyPath', username: 'deploy', privateKeyPath: absoluteKey }).type, 'sftp');
  // ~/ stays as written in the configuration, so the same file works for the same user on another machine.
  assert.equal((validateRemoteDefinition({ ...sftp, auth: 'privateKeyPath', username: 'deploy', privateKeyPath: '~/.ssh/id_ed25519' }) as { privateKeyPath?: string }).privateKeyPath, '~/.ssh/id_ed25519');
  assert.equal(validateRemoteDefinition({ ...sftp, auth: 'agent', username: 'deploy', agentSocket: 'pageant' }).type, 'sftp');
  assert.equal(validateRemoteDefinition({ type: 's3', bucket: 'example-bucket', region: 'us-east-1', awsProfile: 'deploy' }).type, 's3');
  assert.equal(validateRemoteDefinition({ type: 's3', bucket: 'example-bucket', region: 'us-east-1', awsProfile: 'deploy', endpoint: 'https://s3.us-east-1.amazonaws.com' }).type, 's3');
  // gh's own login needs no credential reference; the HTTP API and non-gh endpoints do.
  assert.equal(validateRemoteDefinition({ type: 'github', owner: 'example', repo: 'project', branch: 'main' }).type, 'github');
  assert.equal(validateRemoteDefinition({ type: 'github', owner: 'example', repo: 'project', branch: 'main', transport: 'cli', apiUrl: 'https://ghe.example.test/api/v3' }).type, 'github');
  for (const value of [
    { ...sftp },
    { ...sftp, auth: 'agent' },
    { ...sftp, auth: 'agent', username: 'deploy', credential: 'one' },
    { ...sftp, credential: 'one', username: 'deploy' },
    { ...sftp, credential: 'one', privateKeyPath: absoluteKey },
    { ...sftp, auth: 'agent', username: 'deploy', agentSocket: 'relative.sock' },
    { ...sftp, auth: 'privateKeyPath', username: 'deploy' },
    { ...sftp, auth: 'privateKeyPath', username: 'deploy', privateKeyPath: 'id_ed25519' },
    { ...sftp, auth: 'privateKeyPath', username: 'deploy', privateKeyPath: '~root/.ssh/id_ed25519' },
    { ...sftp, auth: 'privateKeyPath', username: 'deploy', privateKeyPath: '~/.ssh/app_ed25519.pub' },
    { ...sftp, auth: 'privateKeyPath', username: 'deploy', privateKeyPath: absoluteKey, agentSocket: '/tmp/agent.sock' },
    { ...sftp, auth: 'password', credential: 'one' },
    { ...sftp, auth: 'agent', username: 'deploy', passphrase: 'never-in-config' },
    { type: 's3', bucket: 'example-bucket', region: 'us-east-1' },
    { type: 's3', bucket: 'example-bucket', region: 'us-east-1', awsProfile: 'deploy', credential: 'one' },
    { type: 's3', bucket: 'example-bucket', region: 'us-east-1', awsProfile: 'deploy', endpoint: 'https://minio.example.test' },
    { type: 's3', bucket: 'example-bucket', region: 'us-east-1', awsProfile: '../deploy' },
    { type: 'github', owner: 'example', repo: 'project', branch: 'main', transport: 'api' },
    { type: 'github', owner: 'example', repo: 'project', branch: 'main', transport: 'gh' },
    { type: 'github', owner: 'example', repo: 'project', branch: 'main', apiUrl: 'https://git.example.test:8443/api/v3' },
    { type: 'github', owner: 'example', repo: 'project', branch: 'main', transport: 'cli', apiUrl: 'https://git.example.test:8443/api/v3', credential: 'one' },
    { type: 'ftp', host: 'example.test', root: '/' },
  ]) assert.throws(() => validateRemoteDefinition(value), (error: unknown) => error instanceof RemoteError && error.code === 'INVALID_CONFIG', JSON.stringify(value));
  await assert.rejects(validateConfigDocument({ githubCliPath: 'gh' }, path.join(fixtureRoot, 'unused-remote-home')), /absolute/);
});

test('OS, SSH, cloud and GitHub CLI credential locations are protected from MCP file tools', async t => {
  const home = process.platform === 'win32' ? 'C:\\Users\\test' : '/home/test';
  const join = process.platform === 'win32' ? path.win32.join : path.posix.join;
  const locations = credentialLocations({ GH_CONFIG_DIR: join(home, 'custom-gh'), AWS_SHARED_CREDENTIALS_FILE: join(home, 'aws-creds'), APPDATA: join(home, 'AppData', 'Roaming') }, home, process.platform);
  for (const expected of [join(home, '.ssh'), join(home, '.aws'), join(home, '.config', 'gh'), join(home, 'custom-gh'), join(home, 'aws-creds'), join(home, '.git-credentials'), join(home, '.netrc')]) {
    assert(locations.includes(expected), expected);
  }
  if (process.platform === 'darwin') assert(locations.includes(join(home, 'Library', 'Keychains')));
  if (process.platform === 'linux') assert(locations.includes(join(home, '.local', 'share', 'keyrings')));
  if (process.platform === 'win32') assert(locations.includes(join(home, 'AppData', 'Roaming', 'GitHub CLI')));

  // A root containing the home directory still cannot expose those locations to MCP file tools.
  const base = await realpath(await mkdtemp(path.join(fixtureRoot, 'remote-credential-locations-')));
  t.after(() => rm(base, { recursive: true, force: true }));
  await mkdir(path.join(base, '.ssh'));
  const config = await loadConfig({ REMOTE_MCP_ROOTS: JSON.stringify([base]), REMOTE_MCP_HOME: path.join(base, 'remote-home') }, base, base);
  const policy = new PathPolicy(config);
  assert(policy.isSensitive(path.join(base, '.ssh', 'id_ed25519')));
  assert(policy.isSensitive(path.join(base, '.config', 'gh', 'hosts.yml')));
  assert(policy.isSensitive(path.join(base, 'remote-home', 'credentials.vault.json')));
  assert(!policy.isSensitive(path.join(base, 'src', 'index.ts')));
});
