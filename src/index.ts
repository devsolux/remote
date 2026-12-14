import { reportCliFailure, runCli } from './cli.js';

// The published entry point: no test seams, so credentials always use the operating system's store.
runCli(process.argv.slice(2)).catch(reportCliFailure);
