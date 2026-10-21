import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

/** Independent client pass: the official SDK owns the stdio launch, initialization and wire protocol; no Remote MCP module is imported. */
export async function probe({ command, args, cwd, env }) {
  const client = new Client({ name: 'Remote MCP SDK probe', version: '1.0.0' });
  const transport = new StdioClientTransport({ command, args, cwd, env, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', chunk => { stderr += chunk; });
  try {
    await client.connect(transport);
  } catch (error) {
    throw new Error(`The server did not initialize: ${stderr.trim().slice(0, 500) || error.message}`);
  }
  try {
    const instructions = client.getInstructions();
    const { tools } = await client.listTools();
    const config = await client.callTool({ name: 'get_config', arguments: {} });
    const denied = await client.callTool({ name: 'read_file', arguments: { path: '/' } });
    return {
      server: client.getServerVersion(), instructions: typeof instructions === 'string' && instructions.length > 0,
      tools: tools.map(tool => tool.name), config_error: config.isError === true,
      configured: config.structuredContent?.data?.configured, unconfigured_read_denied: denied.isError === true,
    };
  } finally { await client.close(); }
}
