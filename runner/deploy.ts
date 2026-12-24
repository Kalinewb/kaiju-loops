// Releases a green main line (docs/ARCHITECTURE.md sections 3 and 5), ported from deploy.sh in the loop scripts.
// Two ways, chosen by the project's deploy settings:
//   ssh   once the full suite passed: snapshot the container (pct), run the repository's own update script, as it is
//         at that commit, inside it, and read the result it prints. The branches move only when it says "deployed".
//         If they cannot be moved then, later steps try only that again until it works or a newer release replaces it.
//   pull  once the full suite passed: fast-forward the branches on origin. The server updates itself from them.
// With `health` set, the release counts as live once the server answers with the new commit.
//
// One call is one step. This module keeps no files: the caller passes the state the last step returned, stores the
// new one with the outcomes, calls it only for a project that has deploy settings, and runs one step at a time per
// project. The suite's verdict is only what runSuite returns. The script this replaces read it back from a file that
// every other full run rewrote, and held green releases as failed.
// Nothing is ever force-pushed. The outcome texts live here until they move to shared/words.ts (KL-024).
// `hide`, and the hiding of passwords and keys in addresses, are applied to every text before it is cut: a cut through a
// key or an address leaves a part that is no longer recognised. What the step decides from is always the real output.
import type { Words } from '../shared/api.ts';
import { hideInAddresses } from './console.ts';
import { redact } from './hide-secrets.ts';
import { exec, gitEnv } from './process.ts';
import type { ExecOptions, ExecResult } from './process.ts';

/** `projects.deploy`. `every` is in seconds. */
export interface DeployConfig {
  /** Where the container's host is, for example root@host. Set: ssh mode. Not set: pull mode. */
  ssh?: string;
  ctid?: number;
  /** The update script, a file in the repository. Not set or empty: deploy/remote-update.sh. */
  script?: string;
  branches?: string[];
  snapshots?: number;
  every?: number;
  health?: string;
}

/** What the caller stores between steps. Times are epoch milliseconds. */
export interface DeployState {
  /** The last commit that was released. */
  sha: string | null;
  /** A commit that did not pass or could not be installed. It is not tried again. */
  held: string | null;
  /** When the last release was tried: paces `every`. */
  at: number;
  /** false while the server has yet to answer with `sha`. */
  live: boolean;
  /** When the wait for the server began: the first look after the release. */
  waitingSince: number | null;
  /** The server taking too long has been reported. */
  overdue: boolean;
  /** The restore point taken before the last update over ssh. */
  snapshot: string | null;
  /** The settings problem already reported, so that it is said once. */
  refused: string | null;
  /** Installed on the server, but the branches still have to move to it. `at` is the last try, and paces the next. */
  pending: { sha: string; at: number } | null;
}

export type DeployCode =
  | 'deploy_bad_settings' | 'deploy_commit_unreadable' | 'deploy_tests_not_run' | 'deploy_tests_failed'
  | 'deploy_push_refused' | 'deploy_sent' | 'deploy_live' | 'deploy_overdue'
  | 'deploy_script_missing' | 'deploy_snapshot_failed' | 'deploy_done' | 'deploy_branches_not_moved' | 'deploy_branches_moved'
  | 'deploy_rolled_back' | 'deploy_server_refused' | 'deploy_failed' | 'deploy_no_result' | 'deploy_snapshots_kept';

export interface DeployOutcome extends Words { code: DeployCode }

export type SuiteVerdict = 'passed' | 'failed' | 'could_not_run';
export type Run = (command: string, args: string[], options: ExecOptions) => Promise<ExecResult>;

export interface DeployInput {
  config: DeployConfig;
  /** The project's clone, which holds `sha` and has `origin`. */
  repo: string;
  /** The commit to release: the tip of the main line, as a full id. */
  sha: string;
  state: DeployState | null;
  now: number;
  /** Runs the full suite on `sha` with the machine to itself. */
  runSuite(sha: string): Promise<SuiteVerdict>;
  /** git and ssh. */
  run?: Run;
  fetch?: typeof fetch;
  /** Texts to hide, such as keys, in everything that is written down: the outcomes and the log. */
  hide?: readonly string[];
}

export interface DeployStep {
  state: DeployState;
  outcomes: DeployOutcome[];
  /** What the update script printed, when it ran: the caller keeps it as the job's log. */
  log?: string;
}

const EMPTY: DeployState = { sha: null, held: null, at: 0, live: true, waitingSince: null, overdue: false, snapshot: null, refused: null, pending: null };
const DEFAULT_SCRIPT = 'deploy/remote-update.sh';
const OVERDUE_MS = 30 * 60_000;
const UPDATE_TIMEOUT_MS = 20 * 60_000;
const COMMAND_TIMEOUT_MS = 5 * 60_000;
const MAX_SCRIPT_BYTES = 8 * 1024 * 1024;
const SNAPSHOT_NAME = /(?<![\w-])loopdeploy_[0-9a-f]{7}_\d{12}(?![\w-])/g;

/**
 * No keys, and no passwords or tokens that an address carried. An ordinary sign-in reads '//***@host', so it is replaced
 * before hideInAddresses, which finds what that misses, such as a password with a '/' or a key in the path. The query goes
 * last: without it, a password with a '?' would lose the '@' it is recognised by.
 */
export function hideAll(text: string, hide: readonly string[]): string {
  const signIns = text.replace(/\/\/[^/\s'"]+@/g, '//***@');
  return redact(hideInAddresses(signIns), hide).replace(/(https?:\/\/[^\s'"?#]+)[?#][^\s'"]*/g, '$1');
}
/** Fit for a record: hidden as above, one line and not too long. */
const clean = (s: string, hide: readonly string[]) => hideAll(s, hide).replace(/\s+/g, ' ').trim().slice(0, 300);
/** A program's output as it may be written down: with `hide`, exec has hidden the keys before it kept only the end. */
const shown = (r: ExecResult) => r.hidden ?? r;
const why = (r: ExecResult, hide: readonly string[]) =>
  clean(r.error ?? (r.timedOut ? 'timed out' : shown(r).stderr.trim() || shown(r).stdout.trim() || `exit ${r.code}`), hide);
const failed = (r: ExecResult) => r.code !== 0 || r.timedOut || r.error !== undefined;
const short = (sha: string) => sha.slice(0, 7);
const stamp = (now: number) => new Date(now).toISOString().replace(/\D/g, '').slice(0, 12);

/** What is wrong with the settings or the commit, or null. Checked before anything is run. */
function problem(c: DeployConfig, sha: string, hide: readonly string[]): string | null {
  if (typeof sha !== 'string' || !/^([0-9a-f]{40}|[0-9a-f]{64})$/.test(sha)) return `the commit is not a full hex id: ${clean(String(sha), hide)}`;
  if (c.health && typeof c.health !== 'string') return 'health must be an address';
  if (c.branches !== undefined && !(Array.isArray(c.branches) && c.branches.length > 0 && c.branches.every((b) => typeof b === 'string' && b !== ''))) return 'branches must be a list of branch names';
  if (!c.ssh) return null;
  // A target that starts with a dash would be read by ssh as an option.
  if (typeof c.ssh !== 'string' || !/^[^-\s]\S*$/.test(c.ssh)) return 'ssh must be a host such as user@host';
  if (!Number.isInteger(c.ctid) || (c.ctid as number) <= 0) return `ctid must be a positive whole number, not ${clean(String(c.ctid), hide)}`;
  if (c.script && (typeof c.script !== 'string' || /^[/:]|(^|\/)\.\.(\/|$)|\0/.test(c.script))) return 'script must be a path to a file inside the repository';
  return null;
}

/** The last printed line that is a JSON object with "result". The server may print more after it. */
function lastResult(out: string): { result: string; message: string } | null {
  for (const line of out.split('\n').reverse()) {
    let v: unknown;
    try { v = JSON.parse(line); } catch { continue; }
    if (v && typeof v === 'object' && !Array.isArray(v) && 'result' in v) {
      const { result, message } = v as { result: unknown; message?: unknown };
      return { result: String(result), message: typeof message === 'string' ? message : '' };
    }
  }
  return null;
}

type Git = (args: string[], options?: ExecOptions) => Promise<ExecResult>;

/**
 * The update script as it is at `sha`, whatever the files on disk say. `text` is null when the commit has no script
 * there: only a regular file with something in it counts. A folder or a link would be read as a list of names or a
 * path, and every line of that would run as a command on the server. `error` means git could not read it.
 */
async function scriptAt(git: Git, sha: string, path: string, hide: readonly string[]): Promise<{ text: string | null } | { error: string }> {
  const tree = await git(['ls-tree', '-z', '-l', sha, '--', path]);
  if (failed(tree)) return { error: why(tree, hide) };
  const name = path.replace(/^(\.\/)+/, '');
  const entry = tree.stdout.split('\0').map((line) => /^100\d{3} blob ([0-9a-f]+) +(\d+)\t([\s\S]*)$/.exec(line)).find((m) => m?.[3] === name);
  // Too large to hold whole is no script either: half of one must never run.
  if (!entry || Number(entry[2]) > MAX_SCRIPT_BYTES) return { text: null };
  const blob = await git(['cat-file', 'blob', entry[1] as string], { maxBytes: MAX_SCRIPT_BYTES });
  if (failed(blob)) return { error: why(blob, hide) };
  return { text: blob.stdout.trim() ? blob.stdout : null };
}

/** The commit the server says it runs, or '' when it cannot be read. */
async function running(url: string, get: typeof fetch): Promise<string> {
  try {
    const r = await get(url, { signal: AbortSignal.timeout(10_000) });
    if (!r.ok) return '';
    const commit = ((await r.json()) as { commit?: unknown } | null)?.commit;
    return typeof commit === 'string' ? commit : '';
  } catch { return ''; }
}

export async function deployStep(i: DeployInput): Promise<DeployStep> {
  const { config, repo, sha, now } = i;
  const run: Run = i.run ?? exec;
  const hide = i.hide ?? [];
  const outcomes: DeployOutcome[] = [];
  let state: DeployState = { ...EMPTY, ...i.state };
  let log: string | undefined;
  // The plain wordings are fixed sentences. The technical ones also name settings, such as the branches.
  const say = (code: DeployCode, tech: string, plain: string) => { outcomes.push({ code, tech: hideAll(tech, hide), plain }); };
  const done = (): DeployStep => (log === undefined ? { state, outcomes } : { state, outcomes, log });

  const bad = problem(config, sha, hide);
  if (bad) {
    if (state.refused !== bad) say('deploy_bad_settings', `not deployed: ${bad}`, 'The release settings are not filled in correctly, so nothing was released.');
    state.refused = bad;
    return done();
  }
  state.refused = null;

  // Watch the last release until the server runs it.
  if (config.health && state.sha && !state.live) {
    state.waitingSince ??= now;
    const commit = await running(config.health, i.fetch ?? fetch);
    if (commit.length >= 7 && state.sha.startsWith(commit)) {
      state.live = true;
      say('deploy_live', `${short(state.sha)} is live (${clean(config.health, hide)})`, 'The newest version is now running on the server.');
    } else if (!state.overdue && now - state.waitingSince > OVERDUE_MS) {
      state.overdue = true;
      say('deploy_overdue', `${short(state.sha)} was released ${Math.floor((now - state.waitingSince) / 60_000)} min ago but ${clean(config.health, hide)} reports ${clean(commit, hide) || 'nothing readable'}: rolled back, or auto-update is not enabled`,
        'The server has not picked up the newest version after 30 minutes. It may have gone back to the one before, or automatic updates may be switched off there.');
    }
  }

  const every = typeof config.every === 'number' && config.every >= 0 ? config.every : 1800;
  const tooSoon = (at: number) => at > 0 && now - at < every * 1000;
  const git: Git = (args, o = {}) => run('git', args, { cwd: repo, env: gitEnv(), timeoutMs: COMMAND_TIMEOUT_MS, hide: i.hide, ...o });
  const branches = config.branches ?? ['deploy'];
  const push = (commit: string) => git(['push', 'origin', ...branches.map((b) => `${commit}:refs/heads/${b}`)]);

  // Finish an earlier release first, whatever the newest commit is. A refusal was reported at the release, so not again.
  if (state.pending && !tooSoon(state.pending.at)) {
    const commit = state.pending.sha;
    if (failed(await push(commit))) {
      state.pending = { sha: commit, at: now };
    } else {
      state.pending = null;
      say('deploy_branches_moved', `${short(commit)}: ${branches.join(', ')} moved on a later try`, 'New installations now get the same version that was installed on the server.');
    }
  }

  if (sha === state.sha || sha === state.held || tooSoon(state.at)) return done();

  const unreadable = (detail: string) => {
    say('deploy_commit_unreadable', `commit ${short(sha)} could not be read from the clone: ${detail}`, 'The change to release could not be read on this computer just now. Nothing was changed, and it will be tried again.');
    return done();
  };
  const found = await git(['cat-file', '-e', `${sha}^{commit}`]);
  if (failed(found)) return unreadable(why(found, hide));

  // ssh mode: read the script first, so that a commit without one costs no test run and no restore point.
  let source = '';
  if (config.ssh) {
    const script = config.script || DEFAULT_SCRIPT;
    const read = await scriptAt(git, sha, script, hide);
    if ('error' in read) return unreadable(read.error);
    if (read.text === null) {
      state = { ...state, held: sha, at: now };
      say('deploy_script_missing', `${short(sha)} not deployed: no update script file ${clean(script, hide)} at that commit`, 'The newest version has no instructions for updating the server, so it was not released.');
      return done();
    }
    source = read.text;
  }

  let verdict: SuiteVerdict;
  let crash = '';
  try { verdict = await i.runSuite(sha); } catch (e) { verdict = 'could_not_run'; crash = `: ${clean(String((e as Error)?.message ?? e), hide)}`; }
  if (verdict === 'failed') {
    state = { ...state, held: sha, at: now };
    say('deploy_tests_failed', `${short(sha)} not deployed: the full suite failed`, 'The newest version did not pass all the tests, so it was not released. The next change will be tried.');
    return done();
  }
  // Anything but 'passed' says nothing about the commit: nothing is changed or blamed, and the next step tries again.
  if (verdict !== 'passed') {
    say('deploy_tests_not_run', `${short(sha)}: the full suite could not run${crash}`, 'The tests could not be run just now, so nothing was released. It will be tried again.');
    return done();
  }

  const shipped = (live: boolean): DeployState => ({ ...state, sha, held: null, at: now, live, waitingSince: null, overdue: false, pending: null });

  if (!config.ssh) {
    const pushed = await push(sha);
    if (failed(pushed)) {
      state.at = now;
      say('deploy_push_refused', `push of ${short(sha)} to ${branches.join(', ')} failed: ${why(pushed, hide)}`,
        'The newest version could not be sent on for release, because the copy it goes to has changed elsewhere or could not be reached. It will be tried again.');
      return done();
    }
    state = shipped(!config.health);
    say('deploy_sent', `${short(sha)} pushed to ${branches.join(', ')}`,
      config.health ? 'The newest version passed its tests and was sent on. Waiting for the server to start running it.' : 'The newest version passed its tests and was sent on to be released.');
    return done();
  }

  const ctid = String(config.ctid);
  const ssh = (args: string[], o: ExecOptions = {}) => run('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=10', config.ssh as string, ...args], { timeoutMs: COMMAND_TIMEOUT_MS, hide: i.hide, ...o });
  const snapshot = `loopdeploy_${short(sha)}_${stamp(now)}`;
  const taken = await ssh(['pct', 'snapshot', ctid, snapshot, '--description', `'loop deploy of ${sha.slice(0, 12)}'`]);
  if (failed(taken)) {
    state.at = now;
    say('deploy_snapshot_failed', `could not snapshot container ${ctid} before deploying ${short(sha)}, so nothing was run: ${why(taken, hide)}`,
      'A restore point could not be made on the server, so nothing was released. It will be tried again.');
    return done();
  }

  const update = await ssh(['pct', 'exec', ctid, '--', 'bash', '-s', '--', sha], { input: source, timeoutMs: UPDATE_TIMEOUT_MS, maxBytes: 4 * 1024 * 1024 });
  const printed = shown(update);
  log = hideAll([printed.stdout, printed.stderr, update.error ?? '', update.timedOut ? 'stopped after 20 minutes' : ''].filter(Boolean).join('\n'), hide);
  const last = lastResult(update.stdout) ?? lastResult(update.stderr);
  const detail = `${last?.message ? `: ${clean(last.message, hide)}` : ''} (snapshot ${snapshot})`;
  state.snapshot = snapshot;

  if (last?.result === 'deployed') {
    state = shipped(!config.health);
    say('deploy_done', `${short(sha)} deployed over ssh${detail}`, 'The newest version was installed on the server.');
    const pushed = await push(sha);
    if (failed(pushed)) {
      state.pending = { sha, at: now };
      say('deploy_branches_not_moved', `${short(sha)} is deployed but ${branches.join(', ')} could not be moved: ${why(pushed, hide)}`,
        'The server has the newest version, but new installations may still get the one before. It will be tried again.');
    }
  } else {
    state = { ...state, held: sha, at: now };
    const kept = 'A restore point from just before is kept.';
    if (!last) {
      say('deploy_no_result', `${short(sha)}: the update script ended without a result line (${update.timedOut ? 'timed out' : `exit ${update.code}`})${detail}`,
        `Updating the server ended without saying whether it worked, so this version will not be tried again. ${kept}`);
    } else if (last.result === 'rolled_back') {
      say('deploy_rolled_back', `${short(sha)} rolled back${detail}`, `Updating the server to the newest version did not work, so it went back to the one before. ${kept}`);
    } else if (last.result === 'refused') {
      say('deploy_server_refused', `${short(sha)} refused by the server${detail}`, `The server would not take the newest version, so it was not released. ${kept}`);
    } else {
      say('deploy_failed', `${short(sha)} deploy ${clean(last.result, hide)}${detail}`, `Updating the server to the newest version did not work. ${kept}`);
    }
  }

  await prune(ssh, ctid, config.snapshots, say, hide);
  return done();
}

/** Keeps the newest restore points this module made and deletes the older ones of those. No other snapshot is touched. */
async function prune(ssh: (args: string[]) => Promise<ExecResult>, ctid: string, wanted: number | undefined, say: (code: DeployCode, tech: string, plain: string) => void, hide: readonly string[]) {
  const keep = Number.isInteger(wanted) && (wanted as number) > 0 ? (wanted as number) : 5;
  const plain = 'Some old restore points on the server could not be cleared away. Nothing else is affected.';
  const list = await ssh(['pct', 'listsnapshot', ctid]);
  if (failed(list)) { say('deploy_snapshots_kept', `could not list the snapshots of container ${ctid}: ${why(list, hide)}`, plain); return; }
  const at = (name: string) => name.slice(-12);
  const names = [...new Set(list.stdout.match(SNAPSHOT_NAME) ?? [])].sort((a, b) => at(a).localeCompare(at(b)));
  const stuck: string[] = [];
  for (const old of names.slice(0, -keep)) if (failed(await ssh(['pct', 'delsnapshot', ctid, old]))) stuck.push(old);
  if (stuck.length) say('deploy_snapshots_kept', `could not delete from container ${ctid}: ${stuck.join(', ')}`, plain);
}
