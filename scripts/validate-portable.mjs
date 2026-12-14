import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import { root, sha256 } from './common.mjs';

const schemaDigests = {
  'plugin.json': '0a4aad95ce337878ad38802ebf0daa3fde76abe3f65400c86bcbb1ec0b3ab883',
  'mcp.json': '6539175bfcdf43085855183e86da40ea94b166547a72b47ae9a0a390516d3acb',
};

const ajv = new Ajv2020({ allErrors: true });
const pluginRoot = process.argv[2] ? resolve(process.argv[2]) : resolve(root, 'plugin');
for (const [file, digest] of Object.entries(schemaDigests)) {
  const schemaFile = file.replace('.json', '.schema.json');
  const bytes = await readFile(resolve(root, 'schemas/agent-plugins/1.0.0', schemaFile));
  assert.equal(sha256(bytes), digest, `${schemaFile} differs from the pinned upstream bytes`);
  const validate = ajv.compile(JSON.parse(bytes));
  const data = JSON.parse(await readFile(resolve(pluginRoot, file), 'utf8'));
  assert(validate(data), `${file}: ${ajv.errorsText(validate.errors)}`);
}

console.log('Portable plugin and MCP configuration pass both pinned Agent Plugins 1.0.0 schemas.');
