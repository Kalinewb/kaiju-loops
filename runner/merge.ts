// Puts a finished attempt on the main line: fast-forward when the main line has not moved, rebase when it has, then push.
// Only the commit that was built is merged: files that are at another commit when the merge starts push nothing.
// When the main line changed files near the attempt's (the same file or folder), the task's checks run again on the
// rebased commit first, so two changes that each pass alone cannot break the main line together. They run as the
// ordinary tests do: under the project's time limit, and a command that failed is run again up to twice.
// Merges to a project's main line happen only on the project's one machine, one at a time per repository (serial()),
// which is why no lock across machines is needed. Nothing is forced. A conflict is answered when files clash, when the
// checks fail on the combined commit, and when the change, or a part of it, was on the main line and has been taken back
// out since: any other failure of git, in a rebase, a push or the look for a change that was taken out, is an error that
// carries git's own reason. That look never turns a merge that is known to be on the main line into an error when all it
// was for is the choice of the commit to name (standing).
// A stop (the job's signal: the runner is closing, or the server dropped the job) ends a test run or an install that is
// under way, starts no new one and pushes nothing from then on. The answer is an error, never a conflict, so the attempt
// is kept and can be merged again. What the main line already holds comes first: a change that is on it is answered as
// merged, and a push that has started is not cut off and is answered as what it did. A push can arrive and still end with
// an error, so every commit this job tried to push is looked for on the main line after each later fetch, and after the
// last push before the answer says it failed. The answer names that commit, whatever landed on top of it. Each commit is
// also noted in the clone just before its push (notePushed), so that a job which starts the merge again, after the runner
// was lost, looks for it too. One of those that was taken back out since is a conflict; when git sees that a later commit
// put the change back, the answer names that commit (standing). The note only has to hold while the clone does:
// without it the answer comes from comparing changes, as follows. git skips a commit whose change the main line already
// has, also when a later commit took it back out, so neither a rebase that leaves nothing nor one that skipped one of the
// attempt's commits shows that all of the change is there: both are looked at (stillThere). When any of it was taken
// out, nothing is pushed, as it may have been taken out for breaking the tests. When nothing is left to add and it is all
// there, the answer names the newest commit on the main line that makes the same change as one of the attempt's commits,
// and the newest commit of all when none does.
import { existsSync } from 'node:fs';
import { posix } from 'node:path';
import type { CheckSpec, ChecksResult, MergePayload, MergeResult } from '../shared/runner-api.ts';
import { installCause, runChecks } from './checks.ts';
import type { CheckSandbox } from './checks.ts';
import { hideInAddresses } from './console.ts';
import { installPackages } from './install.ts';
import { RunnerHome, branchFor, cleanWorktree, changedFiles, ensureClone, mergeMarkRef, ensureWorktree, forgetPushed, git, gitList, notePushed, pushedCommits, removeAttempt, removeKilledLocks, shownPath } from './git.ts';
import type { Pushed } from './git.ts';
import { redact, serial } from './process.ts';
import { checkSandbox } from './run-sandbox.ts';

const PUSH_TRIES = 3;
/** For a job that a server queued without the project's limit. */
const CHECK_TIMEOUT_S = 600;
const RERUNS = 2;
/** How long the server the code is kept on has to answer, when it is asked whether it can be reached at all. */
const LOOK_TIMEOUT_MS = 30_000;
/** The longest detail a merge answers with. */
const DETAIL_MAX = 4000;
/** The longest list of clashing files that is read, the same as for git's other lists of names. */
const NAMES_MAX = 64 * 1024 * 1024;
const NOT_CHECKED = 'It could not be checked whether the change is still on the main line, so nothing more was pushed.';
const STOPPED = 'The merge was stopped, so nothing was pushed.';

/**
 * A text of git's or of a caught error with the sign-ins in its addresses and the texts in `hide` hidden. Before any cut:
 * a cut through a key or an address leaves a part of it that is no longer recognised.
 */
const hidden = (text: string, hide?: readonly string[]) => redact(hideInAddresses(text), hide ?? []);

/** Git's own reason for a failed command: the end of its error output, or of its normal output when that is empty. */
function reasonOf(r: { out: string; err: string; code: number | null }, hide?: readonly string[]): string {
  const said = hidden(r.err.trim() || r.out, hide).slice(-DETAIL_MAX);
  // No exit code: git was stopped, by the time limit for example, so what it wrote need not say why.
  if (r.code === null) return `${said}\ngit was stopped before it finished`.trim();
  return said || `exit ${r.code}`;
}

/**
 * `lead` and then git's reason, of which a long one keeps its end: git says last what stopped it. The reason comes from
 * reasonOf, so what must be hidden in it is hidden before this second cut.
 */
const withReason = (lead: string, reason: string) => lead + reason.slice(-(DETAIL_MAX - lead.length));

/** The main line's changed files that sit in a folder the attempt changed too (which covers the same file). */
function nearby(mainFiles: string[], ownFiles: string[]): string[] {
  const folders = new Set(ownFiles.map((f) => posix.dirname(f)));
  return mainFiles.filter((f) => folders.has(posix.dirname(f)));
}

/**
 * The commits of `theirs`, after it and `ours` parted, that make the same change as one of the commits of `ours` (git
 * marks them '='), the newest first. A rebase of `ours` onto `theirs` skips those commits of `ours`, and there are none
 * of them exactly when there are none of these.
 */
async function markedSame(repo: string, ours: string, theirs: string): Promise<string[]> {
  const list = await gitList(repo, ['log', '-z', '--topo-order', '--no-show-signature', '--cherry-mark', '--right-only', '--no-merges', '--format=%m%H', `${ours}...${theirs}`]);
  return list.filter((entry) => entry.startsWith('=')).map((entry) => entry.slice(1));
}

/**
 * The commits of the main line that make the same change as one of the attempt's commits. Empty when none does, or when
 * git cannot say: the change is on the main line either way, so a failure here must not change the answer.
 */
const sameChanges = (repo: string, head: string, tip: string) => markedSame(repo, head, tip).catch((): string[] => []);

/**
 * Is `path` one of the files that clash, or inside one? `named` are the files merge-tree names. Where a file meets a
 * folder or a link of the same name, git moves one of them to `name~side`, `side` being the commit as merge-tree was
 * given it: `name` is in that clash too, with all that is in it.
 */
function clashes(named: string[], sides: string[]): (path: string) => boolean {
  const all = new Set(named);
  for (const name of named) {
    for (const side of sides) {
      const at = name.lastIndexOf(`~${side}`);
      if (at > 0) all.add(name.slice(0, at));
    }
  }
  return (path) => {
    for (let part = path; part !== '.'; part = posix.dirname(part)) if (all.has(part)) return true;
    return false;
  };
}

/**
 * Does `tip`, on the main line or rebased onto it, have all of the change of `head`? merge-tree works out, without
 * touching a file, what merging `head` into `tip` would give: the tip's own tree when all of the change is there, another
 * one when some of it is missing. A commit that was pushed is in the tip's own history, so the two would always agree:
 * give asOneCommit() of it instead. Where files clash (exit code 1), later work changed the same lines, and whether the
 * change was taken out under that work cannot be told: those files are left out and count as still there, and all the
 * other files are compared as ever. The limit: a part that was taken out of a file which also clashes is not seen. Any
 * other failure of the command is no answer (a git older than 2.38 does not know --write-tree): this throws, with git's
 * own reason and the texts in `hide` hidden.
 */
async function stillThere(repo: string, tip: string, head: string, hide?: readonly string[]): Promise<boolean> {
  const merged = await git(repo, ['merge-tree', '--write-tree', '--no-messages', '--name-only', '-z', tip, head], { allowFail: true, maxBytes: NAMES_MAX + 1 });
  if (merged.code !== 0 && merged.code !== 1) throw new Error(withReason(`${NOT_CHECKED} Git said: `, reasonOf(merged, hide)));
  // Only the end of a longer output is kept, so it has neither the result nor all the names.
  if (merged.raw.length > NAMES_MAX) throw new Error(`${NOT_CHECKED} There are too many clashing files to list.`);
  // The result's tree, then the names of the clashing files.
  const [result, ...named] = merged.raw.split('\0').filter(Boolean);
  const differing = await gitList(repo, ['diff-tree', '-r', '-z', '--name-only', '--no-renames', '--ignore-submodules=none', `${tip}^{tree}`, result]);
  return differing.every(clashes(named, [tip, head]));
}

/**
 * All that `made` added to the main line, as one new commit that no branch holds. Its parent is the commit `made` was put
 * on, so that is also where it parts from any later main line. merge-tree can be told where two commits part, but only
 * by git 2.40 and newer, and an older one refuses the option.
 */
const asOneCommit = async (repo: string, made: Pushed) =>
  (await git(repo, ['commit-tree', `${made.sha}^{tree}`, '-p', made.onto, '-m', 'The change that was pushed'])).out;

/** Puts the attempt's worktree back to exactly `sha`: checks may leave files behind, and a rebase needs a clean tree. */
async function restore(dir: string, sha: string) {
  await git(dir, ['rebase', '--abort'], { allowFail: true });
  await git(dir, ['reset', '--hard', '--quiet', sha]);
  await cleanWorktree(dir, '-ffdq');
}

/**
 * The task's checks on `sha`, one at a time: a command may commit, and the next run must still judge the commit that
 * will be pushed. A command that failed is run again up to twice, each time on that commit, so that one which fails by
 * chance does not throw away a finished change. One that could not run is not run again. A stop ends the command that
 * is running (which then could not run); null when it came between two runs, and nothing more was started.
 */
async function recheck(dir: string, sha: string, checks: CheckSpec[], sandbox: CheckSandbox, timeoutS: number, log: (t: string) => void, hide?: readonly string[], signal?: AbortSignal): Promise<ChecksResult | null> {
  const putBack = () => git(dir, ['reset', '--hard', '--quiet', sha]);
  for (const check of checks) {
    for (let run = 1; ; run++) {
      if (signal?.aborted) return null;
      // Not runChecks' `rerun`: that runs again in the files the run before left.
      const { result } = await runChecks([check], { cwd: dir, sandbox, timeoutS, log, hide, signal });
      if (result.outcome === 'passed') {
        if (run > 1) log(`"${check.cmd}" failed at first and passed when it was run again (run ${run} of ${RERUNS + 1}).\n`);
        break;
      }
      if (result.outcome !== 'failed' || run > RERUNS) return result;
      log(`failed; run again (${run} of ${RERUNS})\n`);
      await putBack();
    }
    if ((await git(dir, ['rev-parse', 'HEAD'])).out !== sha) await putBack();
  }
  return { outcome: 'passed' };
}

export async function mergeAttempt(
  home: RunnerHome, p: MergePayload, log: (t: string) => void = () => {}, sandbox: CheckSandbox = checkSandbox({ home }, p.install),
  /** Installs the project's packages in the worktree before a recheck; says why when it could not. */
  install: (dir: string) => Promise<string | null> = async (dir) => (p.install ? installPackages({ home, log, hide, signal }, dir, p.project.main_branch, p.install) : null),
  /** Texts to hide in what the checks print and in git's reasons, before these are cut to their end. */
  hide?: readonly string[],
  /** The job's stop signal (see the top of this file). */
  signal?: AbortSignal,
): Promise<MergeResult> {
  const main = p.project.main_branch;
  const remoteMain = `refs/remotes/origin/${main}`;
  let repo: string;
  /**
   * The cause when the clone could not be brought up to date: 'code_unreachable' when the server does not answer one more
   * short question either. When it does, the fault is on this computer (a damaged clone, a full disk) and there is no
   * cause. What git prints here may quote the address, so it is neither logged nor answered. A stopped job is not asked about.
   */
  const whyNotFetched = async (): Promise<Pick<MergeResult, 'cause'>> => {
    const url = p.project.repo_url;
    const clone = home.repoDir(p.project);
    // Without an address only the clone knows one, and without a clone there is nobody to ask.
    if (signal?.aborted || (!url && !existsSync(clone))) return {};
    const look = await git(url ? undefined : clone, ['ls-remote', '--heads', '--', url || 'origin'], { allowFail: true, timeoutMs: LOOK_TIMEOUT_MS });
    return look.code === 0 || signal?.aborted ? {} : { cause: 'code_unreachable' };
  };
  try { repo = await ensureClone(home, p.project); } catch (e) { return { outcome: 'error', detail: hidden((e as Error).message, hide), ...(await whyNotFetched()) }; }
  const wt = await ensureWorktree(home, p.project, p.task.id, p.attempt.n, p.head_sha).catch((e: Error) => e);
  if (wt instanceof Error) return { outcome: 'error', detail: hidden(wt.message, hide) };
  // Set once the files were seen at the built commit, before the merge moves them itself, and kept until it is merged:
  // a merge that was interrupted finds them elsewhere (rebased) and may carry on.
  const mark = mergeMarkRef(p.task.id, p.attempt.n);
  const drop = [
    () => removeAttempt(home, p.project, p.task.id, p.attempt.n),
    () => serial(repo, () => git(repo, ['update-ref', '-d', mark])),
    () => serial(repo, () => forgetPushed(repo, p.task.id, p.attempt.n)),
  ];
  // For what is done once the change is on the main line: nothing that fails then may change the answer, so this never
  // throws. Every step is tried, and one line in all says why the first one that failed did.
  const tidy = async (steps: (() => Promise<unknown>)[]) => {
    let why: string | undefined;
    for (const step of steps) {
      try { await step(); } catch (e) { why ??= (e as Error).message; }
    }
    if (why !== undefined) log(`The change is on ${main}, but what this attempt left on this computer could not be cleared away: ${why.replace(/\s*[\r\n]+\s*/g, ' ')}\n`);
  };

  const stopped = (): MergeResult => {
    log(`${STOPPED}\n`);
    return { outcome: 'error', detail: STOPPED };
  };

  /**
   * The answer when the change, or a part of it, was on the main line and is not in `commit` any more; null when all of it
   * is there. `commit` is the main line's tip, or what the rebase made on it. It looks for `change`, the pushed commit as
   * asOneCommit() gives it, when that is known, and for the built commit otherwise. `what` starts the detail.
   */
  const takenOut = async (commit: string, base: string, change = p.head_sha, what = 'This change'): Promise<MergeResult | null> => {
    let there: boolean;
    try {
      there = await stillThere(repo, commit, change, hide);
    } catch (e) {
      // The branch goes back to the attempt's commits here too (see below); git's first reason is the one to answer with.
      await restore(wt.dir, p.head_sha).catch(() => {});
      throw e;
    }
    if (there) return null;
    // The rebase left the branch at another commit. A discard keeps what the branch holds, which must be the attempt's
    // commits, also after a stop: the server may discard the attempt then.
    await restore(wt.dir, p.head_sha);
    // Not a conflict after a stop: that answer throws the attempt away.
    if (signal?.aborted) return stopped();
    const files = (await changedFiles(repo, base, p.head_sha)).slice(0, 5000);
    const detail = `${what} was already on ${main} and has been taken back out since, so it was not merged.`;
    log(`${detail}\n`);
    return { outcome: 'conflict', files, base: `origin/${main}`, detail, why: 'taken_out' };
  };

  /**
   * Every commit that was tried to be pushed: any of them may have arrived although its answer was lost. Those of an
   * earlier job have `onto`: time has passed since, so such a change may have been taken out again.
   */
  const sent: { sha: string; onto?: string }[] = [];
  const has = async (commit: string, inside: string) => (await git(repo, ['merge-base', '--is-ancestor', commit, inside], { allowFail: true })).code === 0;
  /**
   * The commit that stands for `sha`, which was pushed and whose `change` (asOneCommit) `tip` has: the newest later one
   * that makes the change once more where it had been taken out, and `sha` itself otherwise. git reads the same edit in
   * another place as the same change, so a later commit counts only when the change was missing just before it. When that
   * cannot be checked, the answer is `sha`: the change is known to be on the main line.
   */
  const standing = async (tip: string, sha: string, change: string) => {
    try {
      for (const later of await sameChanges(repo, p.head_sha, tip)) {
        if ((await has(sha, later)) && !(await stillThere(repo, `${later}^`, change, hide))) return later;
      }
    } catch (e) {
      log(`Which commit on ${main} holds the change now could not be checked, so the pushed one is named: ${hidden((e as Error).message, hide).replace(/\s*[\r\n]+\s*/g, ' ')}\n`);
    }
    return sha;
  };
  /** The answer when one of those is in the history of `tip`, tidied and logged; null when none is. */
  const arrived = async (tip: string): Promise<MergeResult | null> => {
    for (const { sha, onto } of sent) {
      if (!(await has(sha, tip))) continue;
      let merged = sha;
      if (onto) {
        const change = await asOneCommit(repo, { sha, onto });
        const gone = await takenOut(tip, (await git(repo, ['merge-base', p.head_sha, onto])).out, change);
        if (gone) return gone;
        merged = await standing(tip, sha, change);
      }
      await tidy(drop);
      log(`${merged.slice(0, 12)} is on ${main}, ${onto ? 'pushed by a merge that was cut off' : 'although the push reported a failure'}\n`);
      return { outcome: 'merged', sha: merged };
    }
    return null;
  };

  /** Fetches the main line and says which commit is its tip, in the repository's turn. */
  const fetchMain = () => serial(repo, async () => {
    await git(repo, ['fetch', 'origin', `+refs/heads/${main}:${remoteMain}`]);
    return (await git(repo, ['rev-parse', remoteMain])).out;
  });

  // Merges take their own turn. The repository's turn is held only around git work on the clone, so that a long run of
  // the checks does not stop other tasks from getting their files.
  return serial(`merge ${repo}`, async () => {
    try {
      // Only this attempt's own job uses the worktree now, so a lock that is there was left by a git command that was
      // killed (a runner stopped during an earlier merge), and it would stop the git commands to come.
      await removeKilledLocks(wt.dir, branchFor(p.task.id, p.attempt.n));
      sent.push(...await serial(repo, () => pushedCommits(repo, p.task.id, p.attempt.n, p.head_sha)));
      for (let tries = 0; tries < PUSH_TRIES; tries++) {
        let tip: string;
        try {
          tip = await fetchMain();
        } catch (e) {
          return { outcome: 'error', detail: hidden((e as Error).message, hide), ...(await whyNotFetched()) };
        }
        // A commit that was pushed before. Before the files are touched: later work on the same lines would make the rebase
        // of what arrived clash. And before the built commit is looked for: one pushed as it was may be taken out by now.
        const earlier = await arrived(tip);
        if (earlier) return earlier;
        // Already there (a merge that was interrupted after its push): nothing to do, and the answer is the same.
        if ((await git(repo, ['merge-base', '--is-ancestor', p.head_sha, tip], { allowFail: true })).code === 0) {
          log(`already on ${main}\n`);
          await tidy(drop);
          return { outcome: 'merged', sha: p.head_sha };
        }
        // Anything added to the files after the build has been through neither the change rules, the tests nor the review.
        if (tries === 0 && (await git(repo, ['rev-parse', '--verify', '--quiet', mark], { allowFail: true })).out !== p.head_sha) {
          const head = (await git(wt.dir, ['rev-parse', 'HEAD'])).out;
          if (head !== p.head_sha) {
            const detail = `The files of this attempt are at commit ${head.slice(0, 12)}, not at ${p.head_sha.slice(0, 12)} which was built, so nothing was pushed.`;
            log(`${detail}\n`);
            return { outcome: 'error', detail };
          }
          await serial(repo, () => git(repo, ['update-ref', mark, head]));
        }
        // Every try starts from the commit that was built, so the main line's changes are counted from where it began.
        await restore(wt.dir, p.head_sha);
        const base = (await git(repo, ['merge-base', p.head_sha, tip])).out;
        if (base !== tip) {
          log(`${main} moved: rebasing ${branchFor(p.task.id, p.attempt.n)} onto it\n`);
          const rebase = await git(wt.dir, ['rebase', tip], { allowFail: true });
          if (rebase.code !== 0) {
            // A list that cannot be read counts as empty: the answer is then git's own reason.
            const files = await gitList(wt.dir, ['diff', '--ignore-submodules=dirty', '--name-only', '--diff-filter=U', '-z']).catch(() => []);
            await git(wt.dir, ['rebase', '--abort'], { allowFail: true });
            // Not a conflict after a stop: that answer throws the attempt away.
            if (signal?.aborted) return stopped();
            if (files.length === 0) {
              const detail = withReason(`The change could not be put on top of the newer work on ${main}. No file clashes, and nothing was pushed. Git said: `, reasonOf(rebase, hide));
              log(`${detail}\n`);
              return { outcome: 'error', detail };
            }
            log(`conflict in ${files.map(shownPath).join(', ')}\n`);
            return { outcome: 'conflict', files, base: `origin/${main}` };
          }
        }
        // The one commit that may be pushed: what is checked below, whatever the checks then do in the worktree.
        const sha = (await git(wt.dir, ['rev-parse', 'HEAD'])).out;
        // Nothing is left after the rebase: the main line has had the change, so there is nothing to check or push.
        if (sha === tip) {
          const gone = await takenOut(tip, base);
          if (gone) return gone;
          log(`already on ${main}\n`);
          const [own] = await sameChanges(repo, p.head_sha, tip);
          await tidy(drop);
          return { outcome: 'merged', sha: own ?? tip };
        }
        // A commit that git skipped may have been taken out since. The others were rebased without it, so pushing them
        // would add only a part of the change.
        if (base !== tip && (await markedSame(repo, tip, p.head_sha)).length > 0) {
          const gone = await takenOut(sha, base, p.head_sha, 'Part of this change');
          if (gone) return gone;
        }
        // Looked at only now, in every try: only the rebase shows that a change is on the main line in a rebased commit.
        if (signal?.aborted) return stopped();
        if (base !== tip && p.task.checks.length > 0) {
          const near = nearby(await changedFiles(repo, base, tip), await changedFiles(repo, base, p.head_sha));
          if (near.length > 0) {
            log(`${main} changed files near this change (${near.slice(0, 20).map(shownPath).join(', ')}): running the checks again\n`);
            const notInstalled = await install(wt.dir);
            if (notInstalled) return { outcome: 'error', detail: notInstalled, ...(signal?.aborted ? {} : { cause: await installCause(sandbox, wt.dir) }) };
            const result = await recheck(wt.dir, sha, p.task.checks, sandbox, p.timeout_s ?? CHECK_TIMEOUT_S, log, hide, signal);
            if (result === null) return stopped();
            if (result.outcome === 'failed') {
              const detail = `"${result.failed!.cmd}" failed once the change was combined with the newer work on ${main}, so nothing was pushed.`;
              log(`${detail}\n`);
              return { outcome: 'conflict', files: near.slice(0, 5000), base: `origin/${main}`, detail: detail.slice(0, 4000), why: 'checks', failed: result.failed };
            }
            if (result.outcome !== 'passed') {
              const detail = `The checks could not run again after ${main} moved, so nothing was pushed: ${result.detail}`;
              log(`${detail}\n`);
              return { outcome: 'error', detail: detail.slice(0, 4000), ...(result.cause ? { cause: result.cause } : {}) };
            }
          }
        }
        // A successful push also rewrites the clone's refs/remotes/origin/<main>, which another job's fetch in the
        // clone rewrites too: the push takes the repository's turn, so the two never collide on that ref's lock.
        // The last look at the stop is inside that turn, so that one which came while waiting for it still counts.
        const pushed = await serial(repo, async () => {
          await notePushed(repo, p.task.id, p.attempt.n, p.head_sha, { sha, onto: tip }).catch((e: Error) => {
            log(`The commit about to be pushed could not be noted on this computer, so a merge that starts again may not recognise it: ${e.message.replace(/\s*[\r\n]+\s*/g, ' ')}\n`);
          });
          return signal?.aborted ? null : git(wt.dir, ['push', 'origin', `${sha}:refs/heads/${main}`], { allowFail: true });
        });
        if (pushed === null) return stopped();
        sent.push({ sha });
        if (pushed.code === 0) {
          await tidy([() => serial(repo, () => git(repo, ['update-ref', remoteMain, sha])), ...drop]);
          log(`pushed ${sha.slice(0, 12)} to ${main}\n`);
          return { outcome: 'merged', sha };
        }
        const reason = reasonOf(pushed, hide);
        const last = tries === PUSH_TRIES - 1;
        log(`push refused (${reason.replace(/\s*[\r\n]\s*/g, ' / ')})${last ? '' : '; trying again'}\n`);
        if (!last) continue;
        // Only a look at the main line tells a moving line from a server that refuses (a rule, a missing right).
        const now = await fetchMain().catch(() => null);
        const refused = `The push to ${main} was refused ${PUSH_TRIES} times`;
        if (now === null) return { outcome: 'error', detail: withReason(`${refused}: `, reason) };
        // A push arrived and only its answer was lost, perhaps with somebody else's commit on top by now.
        const done = await arrived(now);
        if (done) return done;
        if (now === tip) return { outcome: 'error', detail: withReason(`${refused}, although the main line did not move: `, reason), cause: 'push_refused' };
        break;
      }
      return { outcome: 'error', detail: `The push to ${main} was refused ${PUSH_TRIES} times because the main line kept moving.`, cause: 'main_moving' };
    } catch (e) {
      return { outcome: 'error', detail: hidden((e as Error).message, hide) };
    }
  });
}
