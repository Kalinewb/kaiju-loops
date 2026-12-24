// The bisect job (KL-019): find the merged task that broke a project's main line, take its change out, report how it ended.
// The decisions are runner/bisect.ts's; this file validates the ids, makes sure the clone is there, gives it the suite to
// run and maps the answer to what the server is sent. A project that cannot be reached, has no tests, or a job that was
// stopped is "not run": it never blames a task. A stop after a push that could not be checked stays not known. A job with
// `only_look` only asks whether an earlier revert is on the main line: it installs nothing and runs nothing, and a
// repository that cannot be reached leaves that not known.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { bisectAndRevert, lookForRevert } from './bisect.ts';
import type { BisectResult } from './bisect.ts';
import { runChecks } from './checks.ts';
import { hideInAddresses } from './console.ts';
import { ensureClone, safeName } from './git.ts';
import { redact } from './hide-secrets.ts';
import { installPackages } from './install.ts';
import type { ProjectRef } from './git.ts';
import type { JobEnv } from './jobs.ts';
import { checkSandbox } from './run-sandbox.ts';
import type { BisectJobResult, BisectPayload } from '../shared/runner-api.ts';

const SHA = /^[0-9a-f]{7,64}$/;
const notRun = (detail: string): BisectJobResult => ({ outcome: 'not_run', detail: detail.slice(0, 4000) });

const STOPPED_EARLY = 'The job was stopped before it began.';

/** What the server is sent of an answer: the steps without their plain wording, which the server has its own of. */
function done(r: BisectResult): BisectJobResult {
  const out: BisectJobResult = {
    outcome: 'done',
    culprit: r.culprit,
    revert_sha: r.revertSha,
    suspects: r.suspects,
    outcomes: r.outcomes.map((o) => ({ code: o.code, tech: o.tech })),
  };
  if (r.failed) out.failed = r.failed;
  return out;
}

const projectRef = ({ project }: BisectPayload): ProjectRef => ({ id: project.id, key: project.key, repo_url: project.repo_url, main_branch: project.main_branch });

async function lookOnly(env: JobEnv, p: BisectPayload, task: string): Promise<BisectJobResult> {
  if (env.signal.aborted) return notRun(STOPPED_EARLY);
  if (!SHA.test(p.red)) return notRun('A commit named for this search is not a valid commit, so nothing was looked at.');
  const ref = projectRef(p);
  const r = await lookForRevert({ clone: () => ensureClone(env.home, ref), mainBranch: ref.main_branch, red: p.red, task, log: env.log, hide: env.hide, signal: env.signal });
  return r ? done(r) : notRun(STOPPED_EARLY);
}

export async function runBisectJob(env: JobEnv, p: BisectPayload): Promise<BisectJobResult> {
  if (p.only_look !== undefined) return lookOnly(env, p, p.only_look);
  if (p.checks.length === 0) return notRun('There are no tests to run for this project, so the change that broke them cannot be looked for.');
  if (env.signal.aborted) return notRun(STOPPED_EARLY);
  const shas = [p.red, ...(p.green ? [p.green] : []), ...p.merged.flatMap((m) => [m.from, m.sha])];
  if (!shas.every((s) => typeof s === 'string' && SHA.test(s))) return notRun('A commit named for this search is not a valid commit, so nothing was looked at.');
  const ref = projectRef(p);
  let repo: string;
  let workDir: string;
  try {
    repo = await ensureClone(env.home, ref);
    // Under the runner's own folder, so nothing is left in the system's temporary folder either.
    workDir = join(env.home.root, 'worktrees', safeName(ref.key));
    mkdirSync(workDir, { recursive: true });
  } catch (e) {
    env.log(redact(hideInAddresses(`${(e as Error).message}\n`), env.hide ?? []));
    return notRun('The project\'s repository could not be reached, so nothing was looked at.');
  }
  const sandbox = checkSandbox(env, p.install);
  const r = await bisectAndRevert({
    repo,
    mainBranch: ref.main_branch,
    green: p.green,
    red: p.red,
    merged: p.merged.map((m) => ({ taskId: m.task_id, from: m.from, sha: m.sha })),
    suite: async (dir) => {
      const notInstalled = p.install ? await installPackages(env, dir, ref.main_branch, p.install) : null;
      if (notInstalled) return { outcome: 'could_not_run', detail: notInstalled };
      return (await runChecks(p.checks, { cwd: dir, sandbox, timeoutS: p.timeout_s, layer: 'full', signal: env.signal, log: env.log, hide: env.hide })).result;
    },
    workDir,
    log: env.log,
    hide: env.hide,
    signal: env.signal,
  });
  // After a push that could not be checked nobody knows whether anything changed: that answer is sent as it is.
  if (env.signal.aborted && r.culprit && !r.revertSha && r.outcomes.at(-1)?.code !== 'revert_unknown') return notRun('The job was stopped before the change was taken out, so nothing was changed.');
  return done(r);
}
