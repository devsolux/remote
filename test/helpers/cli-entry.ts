import { reportCliFailure, runCli } from '../../src/cli.js';
import { FileProtector } from './test-protector.js';

// Test entry point: the real CLI with a file-backed test key protector, so subprocess tests never touch the
// developer's or CI runner's OS credential store. The published bundle has no such seam.
const directory = process.env.TEST_KEY_PROTECTOR_DIR;
if (!directory) {
  process.stderr.write('TEST_KEY_PROTECTOR_DIR is required.\n');
  process.exitCode = 2;
} else runCli(process.argv.slice(2), { protector: new FileProtector(directory) }).catch(reportCliFailure);
