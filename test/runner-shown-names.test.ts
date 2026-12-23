// An agent chooses the file names. One with a line break must not pass for a line of its own in what the owner reads about
// an install or a merge, while the exact name is still what a result carries.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { RunnerHome, createWorktree } from '../runner/git.ts';
import { installPackages } from '../runner/install.ts';
import { mergeAttempt } from '../runner/merge.ts';
import { checkSandbox } from '../runner/run-sandbox.ts';
import { makeRemote, pushCommit, sh, tempDir } from './helpers/git.ts';

/** Commits `files` in the worktree at `dir` and returns the commit. */
function commit(dir: string, files: Record<string, string>): string {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'work');
  return sh(dir, 'rev-parse', 'HEAD');
}

function project(t: TestContext, main: Record<string, string>) {
  const remote = makeRemote(); const root = tempDir('vibmngr-home-'); const home = new RunnerHome(root);
  t.after(() => { remote.close(); rmSync(root, { recursive: true, force: true }); });
  pushCommit(remote.remote, main, 'The project');
  let log = '';
  const env = { home, sandbox: { platform: 'darwin' as const }, log: (text: string) => { log += text; } };
  return { remote, home, env, log: () => log, ref: { id: 'p1', key: 'N', repo_url: remote.remote, main_branch: 'main' } };
}

/** No line of `text` may begin with what follows the line break in a name. */
function noLineBegins(text: string, rest: string): void {
  assert.ok(!text.split('\n').some((line) => line.startsWith(rest)), text);
}

test('files an install leaves are named on one line, in the reason and in the log', async (t) => {
  const w = project(t, { 'package.json': '{}\n' });
  const wt = await createWorktree(w.home, w.ref, 'N-1', 1);
  const reason = await installPackages(w.env, wt.dir, 'main', { cmd: `touch "$(printf 'left\\nmade up.txt')"`, timeout_s: 60 });
  const shown = JSON.stringify('left\nmade up.txt');
  assert.ok(reason?.includes(`would commit: ${shown}. Add them`), reason ?? w.log());
  assert.ok(w.log().includes(shown), w.log());
  noLineBegins(reason!, 'made up.txt');
  noLineBegins(w.log(), 'made up.txt');
});

test('the log line about changed packages names them on one line', async (t) => {
  const w = project(t, { 'package.json': '{}\n' });
  const wt = await createWorktree(w.home, w.ref, 'N-1', 1);
  commit(wt.dir, { 'lib\nmade up/package.json': '{}\n' });
  assert.equal(await installPackages(w.env, wt.dir, 'main', { cmd: 'true', timeout_s: 60 }), null, w.log());
  assert.ok(w.log().includes(`adds or changes packages (${JSON.stringify('lib\nmade up/package.json')})`), w.log());
  noLineBegins(w.log(), 'made up/package.json');
});

/** Merges an attempt that changed `own` after the main line gained `theirs`; the one check writes down that it ran. */
async function merge(t: TestContext, theirs: string, own: string, check: 'passes' | 'fails') {
  const w = project(t, { 'dir/first.txt': 'first\n' });
  const wt = await createWorktree(w.home, w.ref, 'N-1', 1);
  const head = commit(wt.dir, { [own]: 'mine\n' });
  pushCommit(w.remote.remote, { [theirs]: 'theirs\n' }, 'newer work');
  const ran = join(w.home.root, 'ran');
  const result = await mergeAttempt(w.home, {
    kind: 'merge', head_sha: head, project_stage: 'development', project: { ...w.ref, name: 'Notch' },
    task: { id: 'N-1', title: 't', body: '', hint: null, checks: [{ cmd: `echo ran >> '${ran}'${check === 'fails' ? '; exit 1' : ''}`, expect: 'exit0' }], files: [], allow_test_edits: false },
    attempt: { id: 'a', n: 1, branch: 'loop/N-1-a1' },
  }, w.env.log, checkSandbox(w.env));
  return { result, log: w.log(), ran: existsSync(ran) ? readFileSync(ran, 'utf8') : '' };
}

const ODD = 'dir/x\nmade up.txt';

test('the merge names a file near the change on one line', async (t) => {
  const r = await merge(t, ODD, 'dir/mine.txt', 'passes');
  assert.equal(r.result.outcome, 'merged', r.log);
  assert.equal(r.ran, 'ran\n');
  assert.ok(r.log.includes(`changed files near this change (${JSON.stringify(ODD)}): running the checks again\n`), r.log);
  noLineBegins(r.log, 'made up.txt');
});

test('a merge stopped by its checks reports the exact name', async (t) => {
  const r = await merge(t, ODD, 'dir/mine.txt', 'fails');
  assert.equal(r.result.outcome, 'conflict', r.log);
  assert.deepEqual(r.result.files, [ODD]);
  noLineBegins(r.log, 'made up.txt');
});

test('a name that begins with a space still counts as near in the top folder', async (t) => {
  const r = await merge(t, ' note.txt', 'mine.txt', 'passes');
  assert.equal(r.result.outcome, 'merged', r.log);
  assert.equal(r.ran, 'ran\n');
  assert.ok(r.log.includes('changed files near this change ( note.txt): running the checks again\n'), r.log);
});
