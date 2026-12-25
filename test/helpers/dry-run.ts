// A helper for the walks through the whole dry run (test/web-dry-run-walk*.test.ts), not a test: the words the walks use,
// a world with a real server over HTTP and a real computer that has only the practice AI provider, and what a person can
// do on /setup. The server can be stopped and started again on the same data and address, as an update does it.
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { find, press, props } from './web-harness.ts';
import type { Node_ } from './web-harness.ts';
import { open } from './sample-walk.ts';
import type { Mode } from './sample-walk.ts';
import { openData } from '../../server/db.ts';
import { Auth, LoginLimiter } from '../../server/auth.ts';
import { createApp } from '../../server/app.ts';
import { dailyCopies } from '../../server/daily-copies.ts';
import { Hub } from '../../server/stream.ts';
import { expireLeases } from '../../server/engine/leases.ts';
import { createJoinCode } from '../../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../../runner/index.ts';
import type { RunnerConfig } from '../../runner/index.ts';
import { registryOf } from '../../runner/adapters/index.ts';
import { fakeAdapter } from '../../runner/adapters/fake.ts';
import type { FakeScript } from '../../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../../runner/adapters/types.ts';
import { tempDir } from './git.ts';
import { all, one } from './engine.ts';
import { setup } from './server.ts';

const { markStale } = await import('../../web/src/lib/resource.ts');

export const IDEA = 'A list of the things to do at home';
export const [WHO, WHERE] = ['Who uses it?', 'On what do they use it?'];
export const ANSWER = 'Me and my family.';
export const ASSUMED = 'You use it on your phone.';
export const SUMMARY = { name: 'Home list', text: 'A place for the things to do at home.', first_steps: ['Add a task'], stage: 'prototype', assumptions: [ASSUMED] };

// What the practice provider's own mock and promises say (runner/adapters/fake.ts).
export const EXTRA = 'A reminder in the morning.';
export const [SEE, ADD, DONE] = ['You can see the tasks for today in one list.', 'You can add a task with a few words.', 'A task you marked as done stays done.'];
export const LEFT_OUT = 'Other people cannot see your tasks.';
// What the owner makes of the promises.
export const CHANGED = 'You can add a task with one short line.';
export const OWN = 'The list opens without a password.';

/** The five steps, in their order, by the heading each section is labelled by. */
export const STEPS = ['start-talk', 'choose-look', 'try-mock', 'check-promises', 'confirm-plan'];
export const CONFIRMED = 'Confirmed. It is in your plan now.';

/**
 * What the practice provider is told, run by run. Only the start talk is given an answer; the looks, the mock and the
 * promises keep the provider's own. Each run costs another amount, so that a cost shown for the wrong step is noticed.
 */
export const runs = (): FakeScript[] => [
  { usage: { costUsd: 0.01 }, start: { questions: [WHO, WHERE], summary: null } },
  { usage: { costUsd: 0.02 }, start: { questions: [], summary: SUMMARY } },
  { usage: { costUsd: 0.04 } }, // the looks
  { usage: { costUsd: 0.08 } }, // the mock
  { usage: { costUsd: 0.16 } }, // the promises
];

export interface WorldOptions {
  runs?: FakeScript[];
  /** Awaited while a run of the practice provider is under way. What it throws is thrown by the `work` that ran it. */
  during?: () => unknown;
}

const listen = async (fetch: Parameters<typeof serve>[0]['fetch'], port: number) => {
  const server = serve({ fetch, port, hostname: '127.0.0.1' });
  await new Promise<void>((done, failed) => { server.once('listening', done); server.once('error', failed); });
  return server;
};

/** A server over HTTP, a computer that has joined it with a join code, and the practice provider on that computer. */
export async function world(t: TestContext, options: WorldOptions = {}) {
  const s = setup();
  const home = tempDir('vibmngr-walk-');
  let server = await listen(s.app.fetch, 0);
  const { port } = server.address() as AddressInfo;
  const script = [...(options.runs ?? runs())];
  let broke: unknown;
  const practice: ProviderAdapter = {
    ...fakeAdapter,
    run: async (run) => {
      // The computer takes a throw here for a failed run, so it is kept for the walk to see.
      try { await options.during?.(); } catch (e) { broke ??= e; }
      return fakeAdapter.run({ ...run, env: { ...run.env, VIBMNGR_FAKE_SCRIPT: JSON.stringify(script.shift() ?? { state: 'error' }) } });
    },
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${port}` }).config,
    home, tokenFile: join(home, 'token'), adapter: 'fake', name: 'Test computer', adapters: registryOf([practice]),
    // The sandbox has its own tests, and not every machine can start one.
    sandbox: { available: () => false, allowUnsandboxed: true },
    // The page puts its own fetch over the global one, so the computer keeps the real one.
    fetch: globalThis.fetch,
  };
  let runner: Runner | undefined;
  const leaving: (() => unknown)[] = [];
  /** Closes the page that is open, as a person does who goes elsewhere. */
  const leave = async () => { for (const f of leaving.splice(0)) await f(); };

  /** The address stops answering and the database is closed. */
  const stopServer = async () => {
    (server as unknown as { closeAllConnections(): void }).closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    try { s.db.close(); } catch { /* already closed */ }
  };
  /**
   * A new server on the same data folder and address, started as server/index.ts starts one, and the owner signs in.
   * `s` stays the same object, so a page that is open and every later call of the walk reach the new server.
   */
  const startServer = async () => {
    const db = openData(s.dir, () => {}, 'test-fingerprint');
    const auth = new Auth(db);
    const hub = new Hub();
    const app = createApp({ db, auth, hub, limiter: new LoginLimiter(), trustProxy: true, dailyCopies: dailyCopies({ db, dataDir: s.dir }), dataDir: s.dir, version: 'test', commit: 'test' });
    Object.assign(s, { db, auth, hub });
    s.app.request = app.request; // what `s.call` asks
    expireLeases(app.engine); // what the server does first about jobs left by the one before
    server = await listen(app.fetch, port);
    assert.equal((await s.login()).status, 200, 'signing in after a restart');
  };
  const restart = async () => { await stopServer(); await startServer(); };
  /** Throws what `during` threw. */
  const unbroken = () => { if (broke) throw broke; };

  t.after(async () => {
    try {
      await leave();
      await runner?.stop();
    } finally {
      await stopServer();
      rmSync(home, { recursive: true, force: true });
      s.close();
    }
  });

  await joinServer(config, createJoinCode(s.db).code);
  const machineId = one<{ id: string }>(s.db, 'SELECT id FROM machines').id;
  // The table names only the providers a person can add, so the practice one needs the check off.
  s.db.exec('PRAGMA ignore_check_constraints = ON');
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','fake','Practice',0)").run();
  s.db.exec('PRAGMA ignore_check_constraints = OFF');
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  runner = new Runner(config);
  await runner.connect();
  await s.login();
  return { s, home, runner, leave, leaving, stopServer, startServer, restart, unbroken };
}
export type World = Awaited<ReturnType<typeof world>>;

/** Every page is judged (`check` in sample-walk.ts). `failed` names the step (one of STEPS) that has failed on it. */
export interface Step { failed?: string }

/** Opens /setup, against the server itself, and gives what a person can do there. At a phone's width every button pressed
 *  must be a target of at least 44 px. */
export async function visit(w: World, mode: Mode, { width, failed }: Step & { width?: number } = {}) {
  const m = await open({ after: (f: () => unknown) => { w.leaving.push(f); } } as unknown as TestContext, w.s, '/setup', mode, width);
  const phone = width !== undefined && width < 760;
  const part = (id: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === id);
  const text = (id: string) => part(id)?.textContent ?? '';
  const shown = () => STEPS.filter((id) => part(id));
  const nameOf = (n: Node_) => n.attributes['aria-label'] ?? n.textContent.trim();
  const button = (name: string, box: Node_ = m.box) => find(box, (n) => n.nodeName === 'BUTTON' && nameOf(n) === name);
  const settled = async (where: string, { failed }: Step = {}) => {
    await m.settle();
    if (failed) assert.ok(part(failed), `${mode}: ${where}: no section "${failed}"`);
    m.check(`${mode}: ${where}`, failed ? part(failed) : undefined);
  };
  const click = async (name: string, box?: Node_, step?: Step) => {
    const b = button(name, box);
    assert.ok(b, `no button "${name}"`);
    assert.ok(!props(b).disabled, `"${name}" is switched off`);
    if (phone) assert.match(props(b).className ?? '', /(^| )min-h-target( |$)/, `"${name}" is smaller than a finger needs`);
    await press(b);
    await settled(`after "${name}"`, step);
  };
  /** The control under a label with these words. */
  const field = (label: string) => {
    const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent === label);
    const control = l && find(m.box, (n) => n.attributes.id === l.attributes.for);
    assert.ok(control, `no field "${label}"`);
    return control;
  };
  const type = async (control: Node_, value: string) => {
    await act(async () => { props(control).onChange({ target: { value }, currentTarget: { value } }); });
    await settled('after typing');
  };
  /** The page reads everything again, as it does when its live connection is back. */
  const reread = async (where: string) => {
    await act(async () => markStale());
    await settled(where);
  };
  /** The computer does the one job that waits, and the page hears of it. */
  const work = async (where: string, step?: Step) => {
    const did = await w.runner.runOnce();
    w.unbroken();
    assert.equal(did, true, `${where}: no job waits`);
    await act(async () => markStale('loops'));
    await settled(where, step);
  };
  /** The cost a step names, or nothing when it names none. */
  const costIn = (id: string) => /Cost: (\$\d+\.\d+)\./.exec(text(id))?.[1];
  /** The page the frame of the mock holds. */
  const mockShown = (): string => {
    const frame = find(part('try-mock')!, (n) => n.nodeName === 'IFRAME');
    assert.ok(frame, 'no mock is shown');
    return props(frame).srcDoc;
  };
  await settled('the page as opened', { failed });
  return { ...m, mode, part, text, shown, button, click, field, type, work, reread, costIn, mockShown, settled };
}

/** What the computer reported that the runs for one step cost. */
export const reported = (w: World, role: string) => one<{ usd: number }>(w.s.db,
  "SELECT sum(cost_usd) AS usd FROM model_runs WHERE job_id IN (SELECT id FROM jobs WHERE json_extract(payload,'$.role_name')=?)", role).usd;

export const planItems = async (w: World, projectId: string) => {
  const r = await w.s.call('GET', `/api/projects/${projectId}/plan-items`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return {
    items: (r.json.items as { kind: string; text: string; askedBy: string }[]).map((i) => [i.kind, i.text, i.askedBy]),
    dropped: r.json.dropped as unknown[],
  };
};

/** The dry run started no work: only the role jobs ran, and there is no task, repository or running loop. */
export function nothingStarted(w: World, roles = ['start', 'start', 'looks', 'mock', 'promises']) {
  const jobs = all<{ kind: string; role: string; state: string }>(w.s.db, "SELECT kind, json_extract(payload,'$.role_name') AS role, state FROM jobs ORDER BY created_at, rowid");
  assert.deepEqual(jobs.map((j) => `${j.kind} ${j.role} ${j.state}`), roles.map((role) => `role ${role} done`));
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks').length, 0, 'a task was made');
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 0, 'an attempt was made');
  const loops = all<{ state: string; started_at: number | null }>(w.s.db, 'SELECT state, started_at FROM loops');
  assert.deepEqual(loops.filter((l) => l.state !== 'setting_up' || l.started_at !== null), [], 'a loop was started');
  const projects = all<{ repo_url: string | null; setup_state: string }>(w.s.db, 'SELECT repo_url, setup_state FROM projects');
  assert.deepEqual(projects.map((p) => [p.repo_url, p.setup_state]), [[null, 'setting_up']]);
  const clones = join(w.home, 'repos');
  assert.deepEqual(existsSync(clones) ? readdirSync(clones) : [], [], 'a repository was cloned');
}
