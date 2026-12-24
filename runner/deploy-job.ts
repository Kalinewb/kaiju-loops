// The deploy job (KL-025): one release step for a project, on its machine. The decisions are runner/deploy.ts's; this file
// validates the commit, makes sure the clone is there, gives the step the suite's verdict the server already has (the
// suite is not run again here) and maps the answer to what the server is sent. A commit that is not valid, a repository
// that cannot be reached or a job that was stopped is "not run": nothing was released and nothing is blamed.
import { deployStep } from './deploy.ts';
import type { DeployConfig, DeployState, Run } from './deploy.ts';
import { ensureClone } from './git.ts';
import type { ProjectRef } from './git.ts';
import { redact } from './hide-secrets.ts';
import type { JobEnv } from './jobs.ts';
import { exec, serial } from './process.ts';
import type { DeployJobResult, DeployPayload } from '../shared/runner-api.ts';

/** A full commit id, as runner/deploy.ts wants it. */
const FULL_SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
const notRun = (detail: string): DeployJobResult => ({ outcome: 'not_run', detail: detail.slice(0, 4000) });
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export async function runDeployJob(env: JobEnv, p: DeployPayload): Promise<DeployJobResult> {
  if (env.signal.aborted) return notRun('The job was stopped before it began.');
  if (typeof p.sha !== 'string' || !FULL_SHA.test(p.sha)) return notRun('The version named for this release is not a valid commit, so nothing was released.');
  const ref: ProjectRef = { id: p.project.id, key: p.project.key, repo_url: p.project.repo_url, main_branch: p.project.main_branch };
  try {
    const repo = await ensureClone(env.home, ref);
    if (env.signal.aborted) return notRun('The job was stopped before it began.');
    // Every git command of the step (its pushes included) takes the repository's turn, as the bisect's pushes do, so that
    // another job's fetch on the clone never overlaps one. The commands to the server (ssh) do not wait for it.
    const run: Run = (command, args, options) => (command === 'git' ? serial(repo, () => exec(command, args, options)) : exec(command, args, options));
    const step = await deployStep({
      config: (isObject(p.config) ? p.config : {}) as DeployConfig,
      repo,
      sha: p.sha,
      state: isObject(p.state) ? (p.state as unknown as DeployState) : null,
      now: env.now(),
      runSuite: async () => p.suite,
      run,
      hide: env.hide,
    });
    if (step.log) env.log(step.log.endsWith('\n') ? step.log : `${step.log}\n`);
    return { outcome: 'done', state: step.state, outcomes: step.outcomes.map((o) => ({ code: o.code, tech: o.tech, plain: o.plain })) };
  } catch (e) {
    // Hidden before notRun cuts it: a cut through a key leaves a part that is no longer recognised.
    const message = redact((e as Error)?.message ?? String(e), env.hide ?? []);
    env.log(`${message}\n`);
    return notRun(message);
  }
}
