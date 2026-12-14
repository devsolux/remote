import { spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { root, fail, parsePlan, readPlan } from './common.mjs';

/**
 * Read-only preflight before the one `--apply`: it runs a fresh preview of the saved plan's project and direction through
 * the bundled CLI (never --apply) and reports any drift from what the owner reviewed. With --endpoint it first requires the
 * project's configured remote to be that endpoint, before anything is contacted. Only that remote is contacted; nothing is written.
 */
export function endpointOf(remote) {
  const port = remote.port === undefined ? '' : `:${remote.port}`;
  switch (remote.type) {
    case 'ftp': return `${remote.secure === false ? 'ftp' : 'ftps'}://${remote.host}${port}`;
    case 'sftp': return `sftp://${remote.host}${port}`;
    case 's3': return remote.endpoint ? `${new URL(remote.endpoint).origin}/${remote.bucket}` : `s3://${remote.bucket}`;
    case 'github': return `${remote.apiUrl ? new URL(remote.apiUrl).origin : 'https://github.com'}/${remote.owner}/${remote.repo}`;
    default: throw new Error(`Unknown remote type: ${remote.type}`);
  }
}
const normalize = value => value.trim().replace(/\/+$/u, '').toLowerCase();
const key = entry => `${entry.kind}:${entry.path}`;
const content = entry => JSON.stringify([entry.action ?? null, entry.source_hash ?? null, entry.target_hash ?? null, entry.resolves_conflict ?? null, entry.status ?? null]);

function cli(args, config) {
  const result = spawnSync(process.execPath, [resolve(root, 'plugin/dist/remote.mjs'), ...(config ? ['--config', config] : []), ...args],
    { cwd: root, encoding: 'utf8', timeout: 15 * 60_000, maxBuffer: 512 * 1024 * 1024 });
  if (result.error) throw result.error;
  return result;
}
function adminList(kind, config) {
  const result = cli([kind, 'list'], config);
  if (result.status !== 0) throw new Error(`${kind} list failed: ${result.stderr.trim().slice(0, 500)}`);
  return JSON.parse(result.stdout)[`${kind}s`];
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { values } = parseArgs({ options: { proposal: { type: 'string' }, endpoint: { type: 'string' }, config: { type: 'string' } }, strict: true });
    if (!values.proposal) throw new Error('Usage: node scripts/schedule-preflight.mjs --proposal preview.json [--endpoint sftp://host:22] [--config /absolute/config.json]');
    const reviewed = await readPlan(resolve(values.proposal));
    const { plan } = reviewed;
    const project = adminList('project', values.config).find(item => item.name === plan.project);
    if (!project) throw new Error(`Project ${plan.project} is not configured in this profile; nothing was contacted.`);
    const remote = adminList('remote', values.config).find(item => item.name === project.remote);
    if (!remote) throw new Error(`Project ${plan.project} references a missing remote; nothing was contacted.`);
    const endpoint = endpointOf(remote);
    if (values.endpoint !== undefined && normalize(values.endpoint) !== normalize(endpoint)) {
      throw new Error(`Endpoint mismatch: project ${plan.project} uses ${endpoint}, not ${values.endpoint}. Nothing was contacted.`);
    }
    const overwrite = (plan.overwrite_count ?? 0) > 0;
    const preview = cli([plan.direction, plan.project, ...(overwrite ? ['--overwrite-conflicts'] : [])], values.config);
    // Exit status 2 is a complete preview that has conflicts.
    if (preview.status !== 0 && preview.status !== 2) throw new Error(`The fresh preview failed: ${preview.stderr.trim().slice(0, 500)}`);
    const fresh = parsePlan(preview.stdout, 'The fresh preview');
    const before = new Map(reviewed.entries.map(entry => [key(entry), content(entry)]));
    const after = new Map(fresh.entries.map(entry => [key(entry), content(entry)]));
    const drift = {
      added: [...after.keys()].filter(name => !before.has(name)),
      removed: [...before.keys()].filter(name => !after.has(name)),
      changed: [...after.keys()].filter(name => before.has(name) && before.get(name) !== after.get(name)),
    };
    const drifted = drift.added.length + drift.removed.length + drift.changed.length > 0;
    const status = fresh.plan.can_apply === false ? 'BLOCKED' : drifted ? 'DRIFT' : 'PREFLIGHT_PASSED';
    const counts = item => ({ plan_id: item.plan_id, changes: item.change_count, conflicts: item.conflict_count, overwrites: item.overwrite_count, skipped: item.skipped_count, transfer_bytes: item.transfer_bytes });
    console.log(JSON.stringify({
      status, project: plan.project, direction: plan.direction, endpoint, endpoint_checked: values.endpoint !== undefined,
      reviewed: counts(plan), fresh: { ...counts(fresh.plan), expires_at: fresh.plan.expires_at },
      drift: Object.fromEntries(Object.entries(drift).map(([name, list]) => [name, list.slice(0, 50)])),
      next: status === 'PREFLIGHT_PASSED'
        ? `node plugin/dist/remote.mjs ${values.config ? `--config "${values.config}" ` : ''}${plan.direction} ${plan.project} --apply${overwrite ? ' --overwrite-conflicts' : ''}`
        : 'Review the differences, save a new preview and audit it again (make run-audit).',
      limitation: 'The fresh preview is read-only and its plan is discarded. --apply plans again and rechecks before writing, so changes after this preflight still block or differ.',
    }, null, 2));
    if (status !== 'PREFLIGHT_PASSED') process.exitCode = 1;
  } catch (error) { fail(error.message); }
}
