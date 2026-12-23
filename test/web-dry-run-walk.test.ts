// The whole dry run in one walk (docs/PRODUCT.md "From idea to a working app", steps 1 to 5): from the idea to the
// confirmed plan, pressing the page's own buttons. Nothing stands in for another part: the server, the computer's runner
// and /setup are the real ones, and only the AI provider is the practice one. Each step has its own tests; this one proves
// that they fit together (UX: Peak-End Rule, the whole path is what a person remembers).
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { find, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { MODES, open } from './helpers/sample-walk.ts';
import type { Mode } from './helpers/sample-walk.ts';
import { createJoinCode } from '../server/engine/machines.ts';
import { Runner, configFromArgs, joinServer } from '../runner/index.ts';
import type { RunnerConfig } from '../runner/index.ts';
import { registryOf } from '../runner/adapters/index.ts';
import { fakeAdapter } from '../runner/adapters/fake.ts';
import type { FakeScript } from '../runner/adapters/fake.ts';
import type { ProviderAdapter } from '../runner/adapters/types.ts';
import { usd } from '../shared/insights.ts';
import { words } from '../shared/words.ts';
import { tempDir } from './helpers/git.ts';
import { all, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const { markStale } = await import('../web/src/lib/resource.ts');

const IDEA = 'A list of the things to do at home';
const [WHO, WHERE] = ['Who uses it?', 'On what do they use it?'];
const ANSWER = 'Me and my family.';
const ASSUMED = 'You use it on your phone.';
const SUMMARY = { name: 'Home list', text: 'A place for the things to do at home.', first_steps: ['Add a task'], stage: 'prototype', assumptions: [ASSUMED] };

// What the practice provider's own mock and promises say (runner/adapters/fake.ts).
const EXTRA = 'A reminder in the morning.';
const [SEE, ADD, DONE] = ['You can see the tasks for today in one list.', 'You can add a task with a few words.', 'A task you marked as done stays done.'];
const LEFT_OUT = 'Other people cannot see your tasks.';
// What the owner makes of the promises.
const CHANGED = 'You can add a task with one short line.';
const OWN = 'The list opens without a password.';

/** The five steps, in their order, by the heading each section is labelled by. */
const STEPS = ['start-talk', 'choose-look', 'try-mock', 'check-promises', 'confirm-plan'];
const CONFIRMED = 'Confirmed. It is in your plan now.';

/**
 * What the practice provider is told, run by run. Only the start talk is given an answer; the looks, the mock and the
 * promises keep the provider's own. Each run costs another amount, so that a cost shown for the wrong step is noticed.
 */
const runs = (): FakeScript[] => [
  { usage: { costUsd: 0.01 }, start: { questions: [WHO, WHERE], summary: null } },
  { usage: { costUsd: 0.02 }, start: { questions: [], summary: SUMMARY } },
  { usage: { costUsd: 0.04 } }, // the looks
  { usage: { costUsd: 0.08 } }, // the mock
  { usage: { costUsd: 0.16 } }, // the promises
];

/** A server over HTTP, a computer that has joined it with a join code, and the practice provider on that computer. */
async function world(t: TestContext) {
  const s = setup();
  const home = tempDir('vibmngr-walk-');
  const server = serve({ fetch: s.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((done) => server.once('listening', done));
  const script = runs();
  const practice: ProviderAdapter = {
    ...fakeAdapter,
    run: (run) => fakeAdapter.run({ ...run, env: { ...run.env, VIBMNGR_FAKE_SCRIPT: JSON.stringify(script.shift() ?? { state: 'error' }) } }),
  };
  const config: RunnerConfig = {
    ...configFromArgs([], { VIBMNGR_SERVER: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }).config,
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
  t.after(async () => {
    await leave();
    await runner?.stop();
    (server as unknown as { closeAllConnections(): void }).closeAllConnections();
    await new Promise<void>((done) => server.close(() => done()));
    rmSync(home, { recursive: true, force: true });
    s.close();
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
  return { s, home, runner, leave, leaving };
}
type World = Awaited<ReturnType<typeof world>>;

/** Opens /setup, against the server itself, and gives what a person can do there. Every step taken is judged. */
async function visit(w: World, mode: Mode) {
  const m = await open({ after: (f: () => unknown) => { w.leaving.push(f); } } as unknown as TestContext, w.s, '/setup', mode);
  const part = (id: string) => find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['aria-labelledby'] === id);
  const text = (id: string) => part(id)?.textContent ?? '';
  const shown = () => STEPS.filter((id) => part(id));
  const nameOf = (n: Node_) => n.attributes['aria-label'] ?? n.textContent.trim();
  const button = (name: string, box: Node_ = m.box) => find(box, (n) => n.nodeName === 'BUTTON' && nameOf(n) === name);
  const settled = async (where: string) => { await m.settle(); m.check(`${mode}: ${where}`); };
  const click = async (name: string, box?: Node_) => {
    const b = button(name, box);
    assert.ok(b, `no button "${name}"`);
    assert.ok(!props(b).disabled, `"${name}" is switched off`);
    await press(b);
    await settled(`after "${name}"`);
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
  /** The computer does the one job that waits, and the page hears of it. */
  const work = async (where: string) => {
    assert.equal(await w.runner.runOnce(), true, `${where}: no job waits`);
    await act(async () => markStale('loops'));
    await settled(where);
  };
  /** The cost a step names, or nothing when it names none. */
  const costIn = (id: string) => /Cost: (\$\d+\.\d+)\./.exec(text(id))?.[1];
  /** The page the frame of the mock holds. */
  const mockShown = (): string => {
    const frame = find(part('try-mock')!, (n) => n.nodeName === 'IFRAME');
    assert.ok(frame, 'no mock is shown');
    return props(frame).srcDoc;
  };
  await settled('the page as opened');
  return { ...m, mode, part, text, shown, button, click, field, type, work, costIn, mockShown, settled };
}

/** What the computer reported that the runs for one step cost. */
const reported = (w: World, role: string) => one<{ usd: number }>(w.s.db,
  "SELECT sum(cost_usd) AS usd FROM model_runs WHERE job_id IN (SELECT id FROM jobs WHERE json_extract(payload,'$.role_name')=?)", role).usd;

const planItems = async (w: World, projectId: string) => {
  const r = await w.s.call('GET', `/api/projects/${projectId}/plan-items`);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return {
    items: (r.json.items as { kind: string; text: string; askedBy: string }[]).map((i) => [i.kind, i.text, i.askedBy]),
    dropped: r.json.dropped as unknown[],
  };
};

/** The dry run started no work: only the role jobs ran, and there is no task, repository or running loop. */
function nothingStarted(w: World) {
  const jobs = all<{ kind: string; role: string; state: string }>(w.s.db, "SELECT kind, json_extract(payload,'$.role_name') AS role, state FROM jobs ORDER BY created_at, rowid");
  assert.deepEqual(jobs.map((j) => `${j.kind} ${j.role} ${j.state}`), ['start', 'start', 'looks', 'mock', 'promises'].map((role) => `role ${role} done`));
  assert.equal(all(w.s.db, 'SELECT 1 FROM tasks').length, 0, 'a task was made');
  assert.equal(all(w.s.db, 'SELECT 1 FROM attempts').length, 0, 'an attempt was made');
  const loops = all<{ state: string; started_at: number | null }>(w.s.db, 'SELECT state, started_at FROM loops');
  assert.deepEqual(loops.filter((l) => l.state !== 'setting_up' || l.started_at !== null), [], 'a loop was started');
  const projects = all<{ repo_url: string | null; setup_state: string }>(w.s.db, 'SELECT repo_url, setup_state FROM projects');
  assert.deepEqual(projects.map((p) => [p.repo_url, p.setup_state]), [[null, 'setting_up']]);
  const clones = join(w.home, 'repos');
  assert.deepEqual(existsSync(clones) ? readdirSync(clones) : [], [], 'a repository was cloned');
}

async function walk(t: TestContext, mode: Mode, keep: boolean) {
  const w = await world(t);
  let p = await visit(w, mode);

  // 1. Tell: the idea, one question answered and one left to the app, the summary, and using it.
  assert.deepEqual(p.shown(), STEPS.slice(0, 1));
  const idea = () => find(p.part('start-talk')!, (n) => n.nodeName === 'TEXTAREA')!;
  await p.type(idea(), IDEA);
  await p.click('Ask me questions');
  assert.deepEqual(p.shown(), STEPS.slice(0, 1));
  await p.work('the questions');
  await p.type(p.field(WHO), ANSWER);
  await p.click(`Decide for me: ${WHERE}`);
  await p.click('Send answers');
  assert.deepEqual(p.shown(), STEPS.slice(0, 1));
  await p.work('the summary');
  assert.deepEqual(p.shown(), STEPS.slice(0, 2));
  for (const line of [SUMMARY.name, SUMMARY.text, SUMMARY.first_steps[0]!, ASSUMED]) assert.ok(p.text('start-talk').includes(line), line);
  assert.equal(p.costIn('start-talk'), usd(reported(w, 'start'), true));
  assert.equal(p.costIn('start-talk'), '$0.03');
  await p.click('Use this summary');
  const project = one<{ id: string; name: string }>(w.s.db, 'SELECT id, name FROM projects');
  assert.equal(project.name, SUMMARY.name);

  // 2. Choose a look.
  await p.click('Draw three examples');
  assert.deepEqual(p.shown(), STEPS.slice(0, 2));
  await p.work('the looks');
  assert.equal(p.costIn('choose-look'), usd(reported(w, 'looks'), true));
  assert.equal(p.costIn('choose-look'), '$0.04');
  assert.deepEqual(p.shown(), STEPS.slice(0, 2), 'no mock before a look is chosen');
  await p.click('Choose this look: Big cards');
  assert.deepEqual(p.shown(), STEPS.slice(0, 3));

  // 3. Try the mock.
  await p.click('Make the mock');
  assert.deepEqual(p.shown(), STEPS.slice(0, 3));
  await p.work('the mock');
  assert.deepEqual(p.shown(), STEPS.slice(0, 4));
  assert.ok(p.text('try-mock').includes(`You didn't ask for this${EXTRA}`), p.text('try-mock'));
  assert.equal(props(p.button('Write the promises')!).disabled, true, 'the added part is not decided yet');
  const mock = (await w.s.call('GET', `/api/projects/${project.id}/mock`)).json;
  assert.equal(mock.cost_usd, reported(w, 'mock'));
  assert.equal(usd(mock.cost_usd, true), '$0.08');
  // The page names no cost under the mock yet; one that it does name must be this one.
  assert.ok([undefined, '$0.08'].includes(p.costIn('try-mock')), p.costIn('try-mock'));

  // The page is left and opened again: it goes on where it was, and nothing is asked for again.
  await w.leave();
  p = await visit(w, mode);
  assert.deepEqual(p.shown(), STEPS.slice(0, 4));
  assert.equal(props(idea()).value, IDEA);
  assert.ok(p.text('start-talk').includes(SUMMARY.text));
  assert.ok(p.button('Take back: Big cards'), 'the chosen look is still chosen');
  assert.ok(p.mockShown().includes('Remind me in the morning'));
  assert.deepEqual(p.asked.filter((a) => !a.startsWith('GET ')), [], 'opening the page sends nothing');
  assert.equal(await w.runner.runOnce(), false, 'opening the page made a job');

  const choice = keep ? 'Keep' : 'Remove';
  await p.click(`${choice}: ${EXTRA}`);
  assert.equal(p.button(`${choice}: ${EXTRA}`)!.attributes['aria-pressed'], 'true');
  // A removed part is still in the page's text, and hidden by the app's own style.
  assert.equal(p.mockShown().includes('[id="reminder"]{display:none!important}'), !keep);

  // 4. Check the promises: written, one changed and one added.
  await p.click('Write the promises');
  assert.deepEqual(p.shown(), STEPS.slice(0, 4));
  await p.work('the promises');
  assert.deepEqual(p.shown(), STEPS);
  assert.equal(p.costIn('check-promises'), usd(reported(w, 'promises'), true));
  assert.equal(p.costIn('check-promises'), '$0.16');
  await p.click(`Change: ${ADD}`);
  await p.type(p.field('Change this sentence'), CHANGED);
  await p.click('Save');
  await p.type(p.field('Add to what your app will do'), OWN);
  await p.click('Add');

  // 5. Confirm the plan.
  const expected = [
    ['part', 'Today', 'owner'], ['part', 'Add a task', 'owner'], ...(keep ? [['part', EXTRA, 'ai']] : []),
    ['promise', SEE, 'ai'], ['promise', CHANGED, 'owner'], ['promise', DONE, 'ai'], ['promise', OWN, 'owner'],
    ['not_included', LEFT_OUT, 'ai'],
  ];
  assert.ok(!p.text('confirm-plan').includes(CONFIRMED));
  assert.deepEqual((await planItems(w, project.id)).items, []);
  assert.equal(p.text('confirm-plan').includes(EXTRA), keep);
  await p.click('Confirm the plan');
  assert.ok(p.text('confirm-plan').includes(CONFIRMED), p.text('confirm-plan'));
  assert.deepEqual(await planItems(w, project.id), { items: expected, dropped: [] });

  // Undo takes the items away and brings the button back.
  const note = words('confirm_added', { n: expected.length })[mode === 'advanced' ? 'tech' : 'plain'];
  const message = find(p.box, (n) => n.attributes.role === 'status' && n.textContent.startsWith(note));
  assert.ok(message, `no message "${note}"`);
  await p.click('Undo', message);
  assert.deepEqual(await planItems(w, project.id), { items: [], dropped: [] });
  assert.ok(!p.text('confirm-plan').includes(CONFIRMED));
  await p.click('Confirm the plan');
  assert.ok(p.text('confirm-plan').includes(CONFIRMED), p.text('confirm-plan'));
  assert.deepEqual(p.shown(), STEPS);
  assert.deepEqual(await planItems(w, project.id), { items: expected, dropped: [] });

  assert.equal(await w.runner.runOnce(), false, 'a job is left over');
  nothingStarted(w);
}

for (const mode of MODES) {
  test(`${mode}: from the idea to the confirmed plan, keeping what the AI added`, (t) => walk(t, mode, true));
  test(`${mode}: from the idea to the confirmed plan, removing what the AI added`, (t) => walk(t, mode, false));
}
