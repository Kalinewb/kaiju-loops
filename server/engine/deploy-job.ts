// Hands one release step of a project's main line to its machine (KL-025). The step itself is runner/deploy.ts; this file
// decides when one is worth sending: only when the step would do something, so a quiet project makes no job. What a
// step returns is stored as the job's result, and the next job is given its `state`.
import { isDeepStrictEqual } from 'node:util';
import { rulesFor } from '../../shared/risk.ts';
import type { DeployPayload, ProjectStage } from '../../shared/runner-api.ts';
import type { EngineContext, Outbox } from './context.ts';
import { createJob, getJob, leaseJob } from './jobs.ts';
import type { JobRow } from './jobs.ts';
import { hasWorkLoop } from './project-loops.ts';

/** A deploy job that ended less than this long ago holds the next one back. */
const COOLDOWN_MS = 60_000;
/** The pace of releases when the settings name none (runner/deploy.ts: 1800 seconds). */
const DEFAULT_EVERY_S = 1800;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The stored settings when they are a JSON object with at least one key; otherwise null (nothing to release with). */
function readDeploySettings(text: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(text);
    return isObject(v) && Object.keys(v).length > 0 ? v : null;
  } catch { return null; }
}

/**
 * Would a release step do anything? It mirrors the early returns of deployStep (runner/deploy.ts), so that no job is made
 * for a step that would only return. `lastConfig` is the settings the newest finished step ran with: a settings problem
 * the step already reported waits for the settings to change. `state` is what the last step returned, or null.
 */
export function deployDue(config: Record<string, unknown>, state: unknown, sha: string, now: number, lastConfig?: unknown): boolean {
  const s = isObject(state) ? state : {};
  // A settings problem was reported already: it waits for the settings to change, and then one step looks at them again.
  if (typeof s.refused === 'string' && s.refused !== '') return lastConfig === undefined || !isDeepStrictEqual(config, lastConfig);
  const every = typeof config.every === 'number' && config.every >= 0 ? config.every : DEFAULT_EVERY_S;
  const tooSoon = (at: unknown) => typeof at === 'number' && at > 0 && now - at < every * 1000;
  const pending = isObject(s.pending) ? s.pending : null;
  if (pending && !tooSoon(pending.at)) return true;
  if (config.health && typeof s.sha === 'string' && s.sha !== '' && s.live === false) return true;
  return sha !== s.sha && sha !== s.held && !tooSoon(s.at);
}

/** The commit to release for this stage's mode, and what the whole-suite runs already say about it; null when none is ready. */
function commitToShip(db: EngineContext['db'], projectId: string, stage: ProjectStage): { sha: string; suite: 'passed' | 'failed' } | null {
  const mode = rulesFor(stage, 'low').deploy;
  if (mode === 'after_every_merge') {
    const latest = db.prepare("SELECT merged_sha FROM tasks WHERE project_id=? AND stage='merged' AND merged_at IS NOT NULL AND merged_sha IS NOT NULL ORDER BY merged_at DESC, seq DESC LIMIT 1")
      .get(projectId) as { merged_sha: string } | undefined;
    if (!latest) return null;
    const red = db.prepare("SELECT 1 FROM batches WHERE project_id=? AND sha=? AND ended_at IS NOT NULL AND result='red' LIMIT 1").get(projectId, latest.merged_sha);
    return { sha: latest.merged_sha, suite: red ? 'failed' : 'passed' };
  }
  if (mode === 'after_clean_batch') {
    // A run that could not run has no result and says nothing, so the newest run with a result is the one that counts.
    const last = db.prepare('SELECT sha, result FROM batches WHERE project_id=? AND ended_at IS NOT NULL AND result IS NOT NULL ORDER BY ended_at DESC, started_at DESC LIMIT 1')
      .get(projectId) as { sha: string; result: string } | undefined;
    return last && last.result === 'green' ? { sha: last.sha, suite: 'passed' } : null;
  }
  return null; // on_release: not made by the server yet
}

/**
 * For each project on this machine with a running loop and deploy settings: when the main line has a commit to
 * release and the step would do something, makes the deploy job for this machine, leases it and returns it. Never while
 * the project has a deploy job queued or leased, and not within a minute of one ending.
 */
export function takeDeploy(ctx: EngineContext, _ob: Outbox, machine: { id: string }): JobRow | null {
  const { db } = ctx;
  const now = ctx.now();
  const projects = db.prepare(`SELECT p.id, p.key, p.name, p.repo_url, p.main_branch, p.stage, p.deploy FROM projects p
    WHERE p.machine_id=? AND ${hasWorkLoop('p.id')} ORDER BY p.key`).all(machine.id) as unknown as
    { id: string; key: string; name: string; repo_url: string | null; main_branch: string; stage: ProjectStage; deploy: string }[];
  for (const p of projects) {
    const config = readDeploySettings(p.deploy);
    if (!config) continue;
    if (db.prepare("SELECT 1 FROM jobs WHERE kind='deploy' AND project_id=? AND state IN ('queued','leased')").get(p.id)) continue;
    if (db.prepare("SELECT 1 FROM jobs WHERE kind='deploy' AND project_id=? AND ended_at IS NOT NULL AND ended_at > ?").get(p.id, now - COOLDOWN_MS)) continue;
    const ship = commitToShip(db, p.id, p.stage);
    if (!ship) continue;
    const last = db.prepare("SELECT payload, result FROM jobs WHERE kind='deploy' AND project_id=? AND state='done' AND json_extract(result, '$.outcome')='done' ORDER BY ended_at DESC, created_at DESC, rowid DESC LIMIT 1")
      .get(p.id) as { payload: string; result: string } | undefined;
    let state: unknown = null;
    let lastConfig: unknown;
    if (last) {
      try { state = (JSON.parse(last.result) as { state?: unknown }).state ?? null; } catch { state = null; }
      try { lastConfig = (JSON.parse(last.payload) as { config?: unknown }).config; } catch { lastConfig = undefined; }
    }
    if (!deployDue(config, state, ship.sha, now, lastConfig)) continue;
    const payload: DeployPayload = {
      kind: 'deploy', project: { id: p.id, key: p.key, name: p.name, repo_url: p.repo_url, main_branch: p.main_branch },
      sha: ship.sha, config, state, suite: ship.suite,
    };
    const id = createJob(db, { kind: 'deploy', projectId: p.id, machineId: machine.id, payload }, now);
    leaseJob(db, id, now, ctx.leaseMs);
    return getJob(db, id)!;
  }
  return null;
}
