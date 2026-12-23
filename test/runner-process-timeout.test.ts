// exec() in runner/process.ts: a time limit and a stop hold even when something the program started keeps its output open.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exec } from '../runner/process.ts';

const dir = mkdtempSync(join(tmpdir(), 'vibmngr-exec-'));

// An exec() that waits for a leftover never returns, so each test fails after this long and does not hang. The bounds of
// 60 s inside the tests only say that it came back: on a busy machine node alone can take seconds to start.
const LIMIT = { timeout: 120_000 };

/** Kills every leftover this file started: the children record their numbers in the folder. */
function killLeftovers() {
  for (const f of readdirSync(dir)) {
    const pid = Number(readFileSync(join(dir, f), 'utf8'));
    if (pid > 0) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
  }
}
after(() => { killLeftovers(); rmSync(dir, { recursive: true, force: true }); });

/**
 * A program that starts a child in its own session, with the program's own output handed to it, and writes the child's
 * number down. `after` is what the program does next: stay (a long sleep), or print and exit.
 */
function leaving(name: string, after: string): string[] {
  const script = `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'inherit' });
    writeFileSync(${JSON.stringify(join(dir, name))}, String(c.pid));
    c.unref();
    ${after}`;
  return ['-e', script];
}

const alive = (name: string) => { try { process.kill(Number(readFileSync(join(dir, name), 'utf8')), 0); return true; } catch { return false; } };

test('a time limit holds when a child in its own session keeps the output open', LIMIT, async () => {
  const started = Date.now();
  const r = await exec(process.execPath, leaving('limit.pid', `console.log('before'); setInterval(() => {}, 1000);`), { timeoutMs: 300 });
  const took = Date.now() - started;
  assert.equal(r.timedOut, true);
  assert.equal(r.stdout, 'before\n');
  assert.ok(took < 60000, `returned after ${took} ms, not when the leftover ended`);
  assert.ok(took >= 300, 'not before the limit');
  assert.equal(r.signal, 'SIGKILL');
});

test('a stop through the abort signal holds when a child in its own session keeps the output open', LIMIT, async () => {
  const ctl = new AbortController();
  setTimeout(() => ctl.abort(), 300);
  const started = Date.now();
  const r = await exec(process.execPath, leaving('abort.pid', `setInterval(() => {}, 1000);`), { signal: ctl.signal, timeoutMs: 60_000 });
  const took = Date.now() - started;
  assert.equal(r.timedOut, false);
  assert.ok(took < 60000, `returned after ${took} ms, not when the leftover ended`);
  assert.equal(r.signal, 'SIGKILL');
});

test('a signal that is already stopped returns at once, leftovers or not', LIMIT, async () => {
  const started = Date.now();
  const r = await exec(process.execPath, leaving('early.pid', `setInterval(() => {}, 1000);`), { signal: AbortSignal.abort() });
  assert.ok(Date.now() - started < 60000);
  assert.equal(r.timedOut, false);
});

test('a program that exits 0 and leaves a child behind keeps its code and output, and is not timed out', LIMIT, async () => {
  const started = Date.now();
  const r = await exec(process.execPath, leaving('exit.pid', `console.log('all of it'); console.error('and this');`), { timeoutMs: 20_000 });
  const took = Date.now() - started;
  assert.equal(r.code, 0);
  assert.equal(r.signal, null);
  assert.equal(r.timedOut, false);
  assert.equal(r.stdout, 'all of it\n');
  assert.equal(r.stderr, 'and this\n');
  assert.ok(took < 60000, `returned after ${took} ms, not after the whole limit`);
});

test('a program that exits with a failure and leaves a child behind keeps that exit code', LIMIT, async () => {
  const r = await exec(process.execPath, leaving('fail.pid', `console.log('x'); process.exitCode = 3;`), { timeoutMs: 20_000 });
  assert.equal(r.code, 3); assert.equal(r.timedOut, false); assert.equal(r.stdout, 'x\n');
});

test('a program whose output closes at once does not wait for the grace period', LIMIT, async () => {
  // The program prints the time as its last act, so only the time after it ended is measured, not node's startup.
  // A busy machine can hold up any one run, so one of five has to be quick. A wait for the grace period never is.
  let after = NaN;
  for (let run = 0; run < 5 && !(after < 800); run++) {
    const r = await exec(process.execPath, ['-e', 'console.log("quick"); console.log(Date.now())'], { timeoutMs: 20_000 });
    const returned = Date.now();
    const [first, printed] = r.stdout.split('\n');
    assert.equal(r.code, 0); assert.equal(first, 'quick'); assert.equal(r.timedOut, false);
    after = returned - Number(printed);
  }
  assert.ok(Number.isFinite(after) && after < 800, `returned ${after} ms after the program ended, well under the one-second grace`);
});

test('large output from an ordinary program is complete', LIMIT, async () => {
  const r = await exec(process.execPath, ['-e', `
    const line = 'x'.repeat(99) + '\\n';
    let n = 0; const total = 20000;
    (function write() { while (n < total) { n++; if (!process.stdout.write(line)) { process.stdout.once('drain', write); return; } } })();
  `], { timeoutMs: 20_000, maxBytes: 10 * 1024 * 1024 });
  assert.equal(r.code, 0);
  assert.equal(r.stdout.length, 20000 * 100);
  assert.equal(r.stdout.split('\n').length - 1, 20000);
});

test('what is left in the program\'s own group is stopped after the grace period', LIMIT, async () => {
  const script = `
    const { spawn } = require('node:child_process');
    const { writeFileSync } = require('node:fs');
    const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
    writeFileSync(${JSON.stringify(join(dir, 'group.pid'))}, String(c.pid));
    c.unref();
    console.log('done');`;
  const started = Date.now();
  const r = await exec(process.execPath, ['-e', script], { timeoutMs: 20_000 });
  assert.equal(r.code, 0); assert.equal(r.stdout, 'done\n'); assert.equal(r.timedOut, false);
  assert.ok(Date.now() - started < 60000);
  let gone = false;
  for (let i = 0; i < 600 && !gone; i++) { gone = !alive('group.pid'); if (!gone) await new Promise((res) => setTimeout(res, 50)); }
  assert.ok(gone, 'the child that shared the program\'s group was stopped');
});
