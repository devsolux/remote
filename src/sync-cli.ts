import { parseArgs } from 'node:util';
import type { RuntimeConfig } from './config.js';
import { RemoteError } from './errors.js';
import { PathPolicy } from './path-policy.js';
import type { KeyProtector } from './secure-store.js';
import { SyncService } from './sync.js';

function pageNumber(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!/^\d+$/u.test(value)) throw new RemoteError('INVALID_ARGUMENT', 'Status offset and limit must be decimal integers.');
  return Number(value);
}

export async function runSyncCommand(args: string[], config: RuntimeConfig, options: { protector?: KeyProtector } = {}): Promise<boolean> {
  const command = args[0];
  if (command !== 'status' && command !== 'push' && command !== 'pull') return false;
  const { values, positionals } = parseArgs({ args: args.slice(1), allowPositionals: true, options: {
    apply: { type: 'boolean' }, 'overwrite-conflicts': { type: 'boolean' }, message: { type: 'string' },
    offset: { type: 'string' }, limit: { type: 'string' },
  } });
  if (positionals.length !== 1) throw new RemoteError('INVALID_ARGUMENT', `Usage: ${command} PROJECT${command === 'status' ? ' [--offset N] [--limit N]' : ' [--apply] [--overwrite-conflicts] [--message TEXT]'}`);
  if (command === 'status' && (values.apply || values['overwrite-conflicts'] || values.message !== undefined)) throw new RemoteError('INVALID_ARGUMENT', 'status only accepts --offset and --limit.');
  if (command !== 'status' && (values.offset !== undefined || values.limit !== undefined)) throw new RemoteError('INVALID_ARGUMENT', 'push and pull print the complete plan; --offset and --limit are only available for status.');
  const runtime = new SyncService(config, new PathPolicy(config), options.protector ? { protector: options.protector } : {});
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once('SIGINT', cancel); process.once('SIGTERM', cancel);
  try {
    if (command === 'status') {
      const offset = pageNumber(values.offset, 0);
      const limit = pageNumber(values.limit, 200);
      const result = await runtime.status({ project: positionals[0]!, offset, limit }, controller.signal);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    } else {
      const preview = await runtime.plan({ project: positionals[0]!, direction: command,
        overwrite_conflicts: values['overwrite-conflicts'] ?? false,
        ...(values.message !== undefined ? { message: values.message } : {}) }, controller.signal);
      const planId = preview.plan_id as string;
      // A terminal command prints every bounded page so redirected previews are complete.
      process.stdout.write(`${JSON.stringify({ event: 'plan', ...preview }, null, 2)}\n`);
      let next = (preview.entries as { next_offset?: number }).next_offset;
      while (next !== undefined) {
        const part = runtime.planDetails({ plan_id: planId, offset: next, limit: 1000 });
        process.stdout.write(`${JSON.stringify({ event: 'plan_page', ...part }, null, 2)}\n`);
        next = (part.entries as { next_offset?: number }).next_offset;
      }
      if (values.apply) {
        const result = await runtime.apply({ plan_id: planId }, controller.signal);
        process.stdout.write(`${JSON.stringify({ event: 'applied', ...result }, null, 2)}\n`);
      } else if (!preview.can_apply) process.exitCode = 2;
    }
    return true;
  } finally {
    process.removeListener('SIGINT', cancel); process.removeListener('SIGTERM', cancel);
    runtime.close();
  }
}
