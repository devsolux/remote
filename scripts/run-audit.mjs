import { lstat, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fail, readPlan } from './common.mjs';

/**
 * Offline owner review of a saved push/pull preview and, optionally, the apply records filed after it
 * (`node plugin/dist/remote.mjs push PROJECT --apply > runs/NAME.json 2>&1`). It reads files only: no profile, provider or host
 * is contacted and nothing is written. Findings are a report for the owner, not enforcement.
 */
const RANK = { high: 0, medium: 1, low: 2, info: 3 };
const key = entry => `${entry.kind}:${entry.path}`;
const content = entry => JSON.stringify([entry.action ?? null, entry.source_hash ?? null, entry.target_hash ?? null, entry.resolves_conflict ?? null, entry.status ?? null]);

try {
  const { values } = parseArgs({ options: { proposal: { type: 'string' }, runs: { type: 'string' }, now: { type: 'string' } }, strict: true });
  if (!values.proposal) throw new Error('Usage: node scripts/run-audit.mjs --proposal preview.json [--runs apply-record-dir] [--now ISO-8601]');
  const now = values.now === undefined ? Date.now() : Date.parse(values.now);
  if (!Number.isFinite(now)) throw new Error('--now must be an ISO-8601 timestamp.');
  const { plan, entries } = await readPlan(resolve(values.proposal));
  const findings = [];
  const add = (severity, code, message, paths = []) => findings.push({ severity, code, message, ...(paths.length ? { path_count: paths.length, paths: paths.slice(0, 20) } : {}) });
  const changes = entries.filter(entry => entry.kind === 'change');
  const conflicts = entries.filter(entry => entry.kind === 'conflict');
  const skipped = entries.filter(entry => entry.kind === 'skipped');
  const declared = (plan.change_count ?? 0) + (plan.conflict_count ?? 0) + (plan.skipped_count ?? 0);
  if (entries.length !== declared || new Set(entries.map(key)).size !== entries.length) add('high', 'INCOMPLETE_PREVIEW', `The saved preview lists ${entries.length} of ${declared} entries; save the complete CLI output before reviewing.`);
  if (plan.can_apply === false || conflicts.length) add('high', 'UNRESOLVED_CONFLICTS', 'The plan cannot be applied: both sides changed these files since the last baseline.', conflicts.map(entry => entry.path));
  const overwrites = changes.filter(entry => entry.resolves_conflict);
  if (overwrites.length) add('high', 'OVERWRITES_TARGET_EDITS', `--overwrite-conflicts replaces target-side edits with the ${plan.direction} source; those edits are lost unless saved elsewhere.`, overwrites.map(entry => entry.path));
  const deletions = skipped.filter(entry => /_deleted$/u.test(entry.status ?? ''));
  if (deletions.length) add('medium', 'DELETIONS_NOT_PROPAGATED', 'Files deleted on one side remain on the other; Remote MCP never deletes. Remove them deliberately if intended.', deletions.map(entry => entry.path));
  const updates = changes.filter(entry => entry.action === 'update' && !entry.resolves_conflict);
  if (updates.length) add('low', 'REPLACES_TARGET_FILES', `Existing ${plan.direction === 'push' ? 'remote' : 'local'} files are replaced with the reviewed source content.`, updates.map(entry => entry.path));
  if (plan.capabilities?.atomicBatch === false && changes.length > 1) add('info', 'NON_ATOMIC_BATCH', 'This provider can partially complete a multi-file batch; recheck status after any error.');
  const expires = Date.parse(plan.expires_at);
  if (Number.isFinite(expires) && expires <= now) add('info', 'PLAN_EXPIRED', 'This plan_id has expired, so sync_apply cannot use it. CLI --apply creates and rechecks a fresh plan; compare it with this review first (make preflight).');

  const runs = [];
  if (values.runs !== undefined) {
    const directory = resolve(values.runs);
    const reviewed = new Map(entries.map(entry => [key(entry), content(entry)]));
    for (const name of (await readdir(directory)).sort()) {
      if (!/\.(?:json|log|txt)$/u.test(name) || !(await lstat(join(directory, name))).isFile()) continue;
      let record;
      try { record = await readPlan(join(directory, name), { lenient: true }); } catch (error) { add('medium', 'UNREADABLE_RUN_RECORD', `${name}: ${error.message}`); continue; }
      if (record.plan.project !== plan.project || record.plan.direction !== plan.direction) continue;
      // CLI --apply re-plans before writing; anything it planned beyond the reviewed preview was never reviewed.
      const differing = record.entries.filter(entry => reviewed.get(key(entry)) !== content(entry)).map(entry => entry.path);
      if (differing.length) add('high', 'APPLIED_PLAN_DIFFERS', `${name}: the plan that ran differs from the reviewed preview (new files or different source or target content).`, differing);
      const completed = record.applied?.completed_paths ?? record.progress?.completed_paths ?? [];
      const changed = record.applied?.files_changed ?? record.progress?.files_changed ?? completed.length;
      if (record.progress) {
        add('high', 'PARTIAL_APPLY', `${name}: the apply failed after ${changed} transfer(s)${record.progress.uncertain_path ? `, with an uncertain write to ${record.progress.uncertain_path}` : ''}; baseline_saved=${record.progress.baseline_saved}. Recheck status before retrying.`, completed);
      } else if (!record.applied) add('medium', 'NO_APPLY_CONFIRMATION', `${name}: the record has a plan but no applied event; it is a preview, or a failed run saved without stderr.`);
      runs.push({ file: name, plan_id: record.plan.plan_id, applied: Boolean(record.applied), files_changed: changed,
        baseline_saved: record.applied?.baseline_saved ?? record.progress?.baseline_saved ?? null });
    }
    if (!runs.length) add('info', 'NO_MATCHING_RUNS', `No run record in ${values.runs} matches ${plan.direction} ${plan.project}.`);
  }

  findings.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
  const high = findings.filter(finding => finding.severity === 'high').length;
  console.log(JSON.stringify({
    status: high ? 'FINDINGS_REQUIRE_OWNER_REVIEW' : 'NO_HIGH_FINDINGS', project: plan.project, direction: plan.direction, plan_id: plan.plan_id,
    now: new Date(now).toISOString(), summary: { changes: changes.length, conflicts: conflicts.length, overwrites: overwrites.length, skipped: skipped.length, transfer_bytes: plan.transfer_bytes ?? null },
    runs, findings,
    limitation: 'Read-only audit of saved CLI output. It contacts no provider, reads no profile and approves nothing; a clean audit does not prove that a later apply is safe.',
  }, null, 2));
  if (high) process.exitCode = 1;
} catch (error) { fail(error.message); }
