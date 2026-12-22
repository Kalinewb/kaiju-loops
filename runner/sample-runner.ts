// The sample runner: a Runner that works a scratch repository with the fake provider only, so the sample project moves
// on the screens with no AI key. It makes the repository, joins the server as its own machine and runs the ordinary
// loop (runner/index.ts). Nothing it runs comes from a person: a job for any other repository is not done at all, and a
// job for the scratch one is held to the fake provider and to the sample's own checks (keepToSample), with a script
// made here (sampleAdapter). That is why it, and only it, may go on without bubblewrap.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fakeAdapter } from './adapters/fake.ts';
import type { FakeScript } from './adapters/fake.ts';
import { registryOf } from './adapters/index.ts';
import type { AdapterRegistry } from './adapters/index.ts';
import type { ProviderAdapter, RoleRun } from './adapters/types.ts';
import { gitEnv, safeName } from './git.ts';
import { Runner, configFromArgs, joinServer } from './index.ts';
import type { RunnerConfig } from './index.ts';
import type { CheckSpec, ClaimResponse, JobPayload, RoleInfo } from '../shared/runner-api.ts';

const MAIN = 'main';
/** How long each made-up piece of work takes, so a person can see it happen on the board. */
const WORK_MS = 5000;

// ---------- the made-up ideas ----------

const IDEAS = [
  'Shop: show how many of each thing are left on its page.',
  'Notes app: let people pin a note so that it stays at the top.',
  'API: give the list of invoices one page at a time.',
  'Shop: remember what is in the basket until the next visit.',
  'Notes app: find notes by a word in them.',
  'API: say clearly why a payment was refused.',
  'Shop: send a short thank-you message after an order.',
  'Notes app: undo the last change to a note.',
  'API: let people download a month of entries as a table.',
  'Shop: sort things by price, lowest first.',
  'Notes app: show when each note was last changed.',
  'API: add up the totals for each customer.',
];

/** The text of the nth made-up idea, counting from 1. There are 12. */
export function sampleIdeas(n: number): string {
  const idea = IDEAS[n - 1];
  if (idea === undefined) throw new RangeError(`There are ${IDEAS.length} sample ideas, numbered from 1.`);
  return idea;
}

// ---------- the scratch repository ----------

const FILES: Record<string, string> = {
  'README.md': '# Sample project\n\nEverything here is made up. VibMngr uses it to show how work moves.\n',
  'shop.md': '# Shop\n\nA small shop that sells a few things.\n',
  'notes.md': '# Notes app\n\nShort notes that people keep for themselves.\n',
  'api.md': '# API\n\nInvoices and payments for other programs to read.\n',
};

/**
 * Makes a bare repository at <folder>/origin.git, and a clone of it at <folder>/seed that pushes one commit of a few
 * small files. Returns the bare repository's path. A second call leaves a finished one as it is, with all its history.
 */
export function makeScratchRepo(folder: string): string {
  const root = resolve(folder), origin = join(root, 'origin.git'), seed = join(root, 'seed');
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args],
    { cwd, env: { ...process.env, ...gitEnv() }, stdio: ['ignore', 'ignore', 'pipe'] });
  mkdirSync(root, { recursive: true });
  if (existsSync(origin)) {
    try { git(origin, 'rev-parse', '--verify', '--quiet', `refs/heads/${MAIN}`); return origin; } catch { /* half made: make it again */ }
  }
  for (const dir of [origin, seed]) rmSync(dir, { recursive: true, force: true });
  git(root, 'init', '-q', '--bare', '-b', MAIN, origin);
  git(root, 'clone', '-q', origin, seed);
  for (const [name, text] of Object.entries(FILES)) writeFileSync(join(seed, name), text);
  git(seed, 'add', ...Object.keys(FILES));
  git(seed, 'commit', '-q', '-m', 'Start the sample project');
  git(seed, 'push', '-q', 'origin', `HEAD:${MAIN}`);
  return origin;
}

// ---------- what the fake provider is told ----------

/** The one file a sample task changes. safeName leaves nothing a shell would read as more than a name. */
const sampleFile = (taskId: string) => `changes/${safeName(taskId)}.md`;
const sampleCheck = (taskId: string): CheckSpec => ({ cmd: `test -f ${sampleFile(taskId)}`, expect: 'exit0' });
/** What the whole-suite jobs run: they have no task of their own. */
const SUITE_CHECK: CheckSpec = { cmd: 'test -f README.md', expect: 'exit0' };

/** The script for one run. A build and a review name their task on the first line; a triage holds its id as data. */
function scriptFor(r: RoleRun, delayMs: number): FakeScript {
  const built = /^Task (\S+): (.*)/.exec(r.prompt);
  const id = built?.[1] ?? /^ {2}"id": "([^"]+)",?$/m.exec(r.prompt)?.[1] ?? 'task';
  return {
    files: [{ path: sampleFile(id), content: `# ${built?.[2] ?? 'Sample change'}\n\nA made-up change for the sample project. No AI wrote it.\n\nReference: ${r.runId}\n` }],
    commit: `Sample change for ${id}`,
    verdict: { pass: true, summary: 'The sample change is small and does what the task says.' },
    triage: {
      decision: 'now', size: 'S', risk: 'low', priority: 'medium', priority_reason: 'A small change to the sample project, so it can be built now.',
      goal: '', checks: [sampleCheck(id)], files: [sampleFile(id)],
    },
    delayMs,
  };
}

/** The fake provider, told what to do by this file alone: nothing in a task's text or in the job's environment steers it. */
function sampleAdapter(workMs: number): ProviderAdapter {
  // No pause for a run that is already stopped: the fake provider's pause only ends early for a stop that comes during it.
  return { ...fakeAdapter, run: (r) => fakeAdapter.run({ ...r, env: { VIBMNGR_FAKE_SCRIPT: JSON.stringify(scriptFor(r, r.signal.aborted ? 0 : workMs)) } }) };
}

// ---------- what a job may hold ----------

/** A provider and a project name that nothing has: a job that holds them ends before it starts or clones anything. */
const NOT_OURS = 'sample-projects-only';

/**
 * A job as the sample runner will do it. The check commands a job carries run in a shell with no sandbox around them,
 * and a person can change them, so they are never taken from the server. A job for any repository but the scratch one
 * (a person can put a project of their own on this machine) loses its address and its provider: it ends as this
 * machine's failure, so nothing is run for it and nothing is ever reported as done.
 */
export function keepToSample(p: JobPayload, origin: string): JobPayload {
  const ours = p.project.repo_url === origin;
  const project = ours ? { ...p.project, main_branch: MAIN } : { ...p.project, repo_url: null, key: NOT_OURS };
  // Whoever the task was given to, the fake provider does the work.
  const role = (r: RoleInfo): RoleInfo => ({ ...r, provider_kind: ours ? fakeAdapter.kind : NOT_OURS, model: null });
  switch (p.kind) {
    case 'build': case 'review': return { ...p, project, role: role(p.role), task: { ...p.task, checks: [sampleCheck(p.task.id)] } };
    case 'checks': return { ...p, project, task: { ...p.task, checks: [sampleCheck(p.task.id)] }, layers: undefined };
    case 'merge': return { ...p, project, task: { ...p.task, checks: [sampleCheck(p.task.id)] } };
    case 'role': return { ...p, project, role: role(p.role) };
    case 'batch': case 'bisect': return { ...p, project, checks: [SUITE_CHECK] };
    case 'deploy': return { ...p, project, config: {} };
  }
}

/** Every job is rewritten as it arrives, and any provider key sent with it is dropped. */
const sampleFetch = (origin: string): typeof fetch => async (input, init) => {
  const res = await fetch(input, init);
  if (!res.ok || !String(input).endsWith('/api/runner/claim')) return res;
  const { job } = await res.json() as ClaimResponse;
  const kept: ClaimResponse = { job: job && { id: job.id, lease_until: job.lease_until, payload: keepToSample(job.payload, origin) } };
  return new Response(JSON.stringify(kept), { status: res.status, headers: { 'content-type': 'application/json' } });
};

// ---------- the runner ----------

export interface SampleRunnerOptions {
  /** Holds the scratch repository and the runner's own files. */
  folder: string;
  /** The address of the VibMngr server. */
  server: string;
  /** Needed the first time only: after that the runner keeps its key in the folder. */
  joinCode?: string;
  /** The machine's name on the screens. */
  name?: string;
  pollMs?: number;
  /** How long each made-up piece of work takes. */
  workMs?: number;
}

export interface SampleRunner {
  /** The scratch repository. The sample project's repository address must be exactly this, or its jobs are not done. */
  origin: string;
  runner: Runner;
  adapters: AdapterRegistry;
  /** Stops claiming, ends what is running and waits for it to report. */
  stop(): Promise<void>;
}

/** Makes the scratch repository, joins the server if this folder has not yet, and starts working. */
export async function startSampleRunner(o: SampleRunnerOptions): Promise<SampleRunner> {
  const origin = makeScratchRepo(o.folder);
  const { config: defaults, join: code } = configFromArgs([], { VIBMNGR_SERVER: o.server, VIBMNGR_RUNNER_HOME: join(resolve(o.folder), 'home'), VIBMNGR_JOIN_CODE: o.joinCode });
  const adapters = registryOf([sampleAdapter(o.workMs ?? WORK_MS)]);
  const config: RunnerConfig = {
    ...defaults,
    name: o.name ?? 'Sample machine',
    pollMs: o.pollMs ?? defaults.pollMs,
    adapter: fakeAdapter.kind,
    adapters,
    fetch: sampleFetch(origin),
    // Bubblewrap is used where it starts. Where it does not, this runner goes on anyway, because all it runs is the
    // scripted fake provider and the sample's own checks, and nothing a person typed. NEVER give this setting to a
    // runner with a real provider.
    sandbox: { allowUnsandboxed: true },
  };
  if (code) await joinServer(config, code);
  else if (!existsSync(config.tokenFile)) throw new Error('The sample machine has not joined yet, so it needs a join code.');
  const runner = new Runner(config);
  runner.begin();
  return {
    origin, runner, adapters,
    // Twice: a job that was being handed out while the first stop ran is stopped by the second.
    stop: async () => { await runner.stop(); await runner.stop(); },
  };
}
