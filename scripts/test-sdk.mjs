import { lstat, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { root, readJSON, fail, isolatedEnv } from './common.mjs';

const sdk = resolve(root, 'probe/node_modules/@modelcontextprotocol/sdk');
const expected = ['get_config', 'project_list', 'project_status', 'remote_list', 'remote_read_file', 'sync_plan', 'sync_plan_details', 'sync_apply'];
try {
  if (!(await lstat(join(sdk, 'package.json')).catch(() => undefined))?.isFile()) {
    console.error(JSON.stringify({ status: 'NOT_RUN', reason: 'The official MCP SDK probe is not installed; run make setup-probe (explicit network step) first.', probe: 'probe/package.json' }, null, 2));
    process.exitCode = 2;
  } else {
    const { version } = await readJSON('probe/node_modules/@modelcontextprotocol/sdk/package.json');
    const pkg = await readJSON('package.json');
    const { probe } = await import(pathToFileURL(resolve(root, 'probe/sdk-client.mjs')).href);
    // A fresh private home: no roots, projects or credentials, so the probe proves the closed default.
    const base = await mkdtemp(join(await realpath(tmpdir()), 'remote-mcp-sdk-probe-'));
    try {
      const result = await probe({ command: process.execPath, args: [resolve(root, 'plugin/dist/remote.mjs')], cwd: base, env: isolatedEnv({ REMOTE_MCP_HOME: join(base, 'home') }) });
      if (result.server?.name !== 'remote' || result.server?.version !== pkg.version) throw new Error(`Unexpected server identity through the SDK: ${JSON.stringify(result.server)}`);
      if (result.tools.length !== 22 || expected.some(name => !result.tools.includes(name))) throw new Error(`Unexpected tool registry through the SDK: ${result.tools.join(', ')}`);
      if (!result.instructions) throw new Error('The SDK client received no initialization instructions.');
      if (result.config_error || result.configured !== false) throw new Error('get_config failed or reported access in an empty private home.');
      if (!result.unconfigured_read_denied) throw new Error('An unconfigured server allowed a file read; no interoperability is claimed.');
      console.log(JSON.stringify({ status: 'SDK_PROBE_PASSED', client: { package: '@modelcontextprotocol/sdk', version, install: 'probe/ (lockfile integrity hashes)' }, server: result.server, tool_count: result.tools.length,
        fixture: 'bundled plugin/dist/remote.mjs over stdio with an empty temporary REMOTE_MCP_HOME', covered: 'initialize, instructions, tools/list, get_config, denied read_file, close',
        actual_claude_codex_host_test: 'NOT_RUN', remote_providers_contacted: 0 }, null, 2));
    } finally { await rm(base, { recursive: true, force: true }); }
  }
} catch (error) { fail(error.message); }
