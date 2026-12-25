// A change on a project's page that gets no answer ends with a plain reason: the buttons work again, the lists are read
// again, and a form keeps what was typed.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { byText, choose, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { words } from '../shared/words.ts';
import type { Mode, SetupView } from '../shared/api.ts';

const { LoopChecksScreen, LoopSettingsScreen, LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { SEND_LIMIT_MS } = await import('../web/src/lib/api.ts');
const { connection } = await import('../web/src/lib/connection.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PLAIN = 'VibMngr did not answer in time. It may still have been done, so look before you do it again.';
const TECH = 'no answer to the request within the time limit of 30 seconds; the server may have processed the request';

const PERSON = { id: 'n1', template: 'engineer', name: 'Ada', jobLine: 'Builds.', instructions: '', may: 'write', runs: 'always', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1 };
const RULE = { id: 'r1', match: {}, personId: 'n1', tier: 'standard', thenPersonId: null, labelPlain: 'Everything else → Ada', labelTech: '* → Ada' };
const SETTINGS = {
  values: { preset_id: 'small', goal: 'steady', finish_by: null, week_share: 50, engineers_max: 2, max_attempts: 3, batch_merges: 5, batch_age_s: 21600 },
  choices: { presets: [{ value: 'small', label: 'Small team' }] },
};
const PROJECT = { repo_url: 'https://example.test/app.git', main_branch: 'main', release_branch: null, name: 'App', machine_id: 'm1', stage: 'development', owner_only_paths: [] };
const GETS: Record<string, object> = {
  '/api/projects': { projects: [{ id: 'p1', setup_state: 'ready', values: PROJECT }], choices: { machines: [{ value: 'm1', label: 'Laptop' }] } },
  '/api/projects/p1/rules': { rules: [RULE] },
  '/api/projects/p1/people': { people: [PERSON], choices: { providers: [] } },
  '/api/projects/p1/areas': { areas: [{ id: 'a1', name: 'login', globs: ['src/auth/**'] }] },
  '/api/projects/p1/approvals': { approvals: [] },
  '/api/projects/p1/checks': { static: [], full: [], timeout_s: 1200 },
  '/api/loops/p1/settings': SETTINGS,
  '/api/presets': { presets: [{ id: 's1', name: 'Night crew', line: '', people: 'Engineer', usedBy: [] }] },
};

const PAGES = { team: LoopTeamScreen, checks: LoopChecksScreen, settings: LoopSettingsScreen };

/** Lets promises and drawing run without moving the clock, which the tests move by hand. */
const flush = async () => { for (let i = 0; i < 20; i++) await act(async () => { await new Promise<void>((r) => setImmediate(r)); }); };

/** One of the project's pages on a clock that stands still once `freeze` is called. Each held answer waits until it is given. */
async function page(t: TestContext, on: keyof typeof PAGES, o: { mode?: Mode; setup?: SetupView } = {}) {
  connection.report(true);
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: `/loop/:project/${on}`, element: createElement(Fragment, null, createElement(PAGES[on]), createElement(ToastHost)) }], { initialEntries: [`/loop/p1/${on}`] });
  const m = await mount(t, () => createElement(Later));
  for (const [path, body] of Object.entries(GETS)) m.net.on(`GET ${path}`, () => body);
  const me = { user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: o.setup ?? 'all' };
  await act(async () => { setMe(me); show(true); });
  await m.settle();

  const answers: ((r: Response) => void)[] = [];
  const hold = (key: string) => m.net.on(key, () => new Promise<Response>((r) => { answers.push(r); }));
  const freeze = () => t.mock.timers.enable({ apis: ['setTimeout'] });
  const tick = async (ms: number) => { await act(async () => { t.mock.timers.tick(ms); }); await flush(); };
  /** A switched-off button takes no press, as in a browser. */
  const tap = async (n: Node_ | undefined) => { if (props(n!).disabled) return; await press(n); await flush(); };
  const button = (label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label));
  const sent = (method: string, path: string) => m.net.sent.filter((s) => s.method === method && s.path === path).length;
  const form = (label: string) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === label)!;
  /** The control under a field's label, anywhere on the page or in `within`. */
  const control = (label: string, within: Node_ = m.box) => {
    const l = find(within, (n) => n.nodeName === 'LABEL' && n.textContent === label)!;
    return find(within, (n) => n.attributes.id === (l.attributes.for ?? props(l).htmlFor))!;
  };
  const type = async (n: Node_, value: string) => { await act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); }); await flush(); };
  const submit = async (n: Node_) => { await act(async () => { props(n).onSubmit({ preventDefault() {} }); }); await flush(); };
  const advanced = async () => { await act(async () => setMe({ ...me, mode: 'advanced' })); await flush(); };
  return { m, answers, hold, freeze, tick, tap, button, sent, form, control, type, submit, advanced };
}
type Page = Awaited<ReturnType<typeof page>>;

/** Presses, waits the whole limit, sees the sentence, sees `read` asked again, and sees a second press send again. */
async function givesUp(a: Page, method: string, path: string, read: string, act_: () => Promise<void>, says = PLAIN) {
  await act_();
  assert.equal(a.sent(method, path), 1);
  const reads = a.sent('GET', read);
  await a.tick(SEND_LIMIT_MS - 1);
  await act_();
  assert.equal(a.sent(method, path), 1, 'still waiting, so the second press sends nothing');
  assert.ok(!a.m.view().includes(says));
  await a.tick(1);
  assert.ok(a.m.view().includes(says), 'the sentence');
  assert.ok(a.sent('GET', read) > reads, 'read again');
  await act_();
  assert.equal(a.sent(method, path), 2, 'a second press sends a second request');
}

const AREAS = '/api/projects/p1/areas';

for (const [mode, says, other] of [['simple', PLAIN, TECH], ['advanced', TECH, PLAIN]] as const) {
  test(`${mode}: adding an area without an answer ends with the sentence and the form keeps its text`, async (t) => {
    const a = await page(t, 'checks', { mode });
    a.hold(`POST ${AREAS}`);
    await a.tap(a.button('Add an area'));
    const name = () => a.control('Name', a.form('Add an area'));
    await a.type(name(), 'deploy scripts');
    await a.type(a.control('Files or folders', a.form('Add an area')), 'deploy/**');
    a.freeze();
    await givesUp(a, 'POST', AREAS, AREAS, () => a.tap(a.button('Add this area')), says);
    assert.ok(!a.m.view().includes(other));
    assert.equal(props(name()).value, 'deploy scripts');
    assert.equal(props(a.control('Files or folders', a.form('Add an area'))).value, 'deploy/**');
  });
}

test('adding a person without an answer keeps the form and what was typed', async (t) => {
  const a = await page(t, 'team');
  const path = '/api/projects/p1/people';
  a.hold(`POST ${path}`);
  await a.tap(a.button('Add a person'));
  await a.tap(a.button('Security auditor'));
  const name = () => a.control('Name', a.form('Add a person'));
  await a.type(name(), 'Grace');
  a.freeze();
  await givesUp(a, 'POST', path, path, () => a.tap(a.button('Add this person')));
  assert.equal(props(name()).value, 'Grace');
});

test('saving a rule without an answer keeps the form and what was typed', async (t) => {
  const a = await page(t, 'team');
  const path = '/api/projects/p1/rules';
  a.hold(`POST ${path}`);
  await a.tap(a.button('Add a rule'));
  const select = (label: string) => a.control(label, a.form('Add a rule'));
  await a.type(select('When'), 'words');
  await a.type(select('Words'), 'login, tokens');
  await a.type(select('Give it to'), 'n1');
  a.freeze();
  await givesUp(a, 'POST', path, path, () => a.tap(a.button('Add this rule')));
  assert.equal(props(select('Words')).value, 'login, tokens');
  assert.equal(props(select('Give it to')).value, 'n1');
});

test('saving the test settings without an answer keeps the form and what was typed', async (t) => {
  const a = await page(t, 'checks', { mode: 'advanced' });
  const path = '/api/projects/p1/checks';
  a.hold(`PATCH ${path}`);
  await a.tap(a.button('Change how it is tested'));
  const quick = () => a.control('Quick checks, one command per line');
  await a.type(quick(), 'npm run lint');
  const save = () => a.tap(find(a.form('Test settings'), (n) => n.nodeName === 'BUTTON' && n.textContent === 'Save'));
  a.freeze();
  await givesUp(a, 'PATCH', path, path, save, TECH);
  assert.equal(props(quick()).value, 'npm run lint');
});

test('saving a preset without an answer keeps the form and what was typed', async (t) => {
  const a = await page(t, 'team');
  const path = '/api/projects/p1/presets';
  a.hold(`POST ${path}`);
  await a.tap(a.button('Save this setup as my preset'));
  const name = () => a.control('Name', a.form('Save this setup as my preset'));
  await a.type(name(), 'Day crew');
  a.freeze();
  await givesUp(a, 'POST', path, '/api/presets', () => a.tap(a.button('Save preset')));
  assert.equal(props(name()).value, 'Day crew');
});

for (const [what, on, label, path, read] of [
  ['a rule', 'team', 'Remove: Everything else → Ada', '/api/rules/r1', '/api/projects/p1/rules'],
  ['an area', 'checks', 'Remove: login', '/api/areas/a1', AREAS],
  ['a preset', 'team', 'Remove preset Night crew', '/api/presets/s1', '/api/presets'],
] as const) {
  test(`removing ${what} without an answer says the sentence and can be pressed again`, async (t) => {
    const a = await page(t, on);
    a.hold(`DELETE ${path}`);
    a.freeze();
    await a.tap(a.button(label));
    const reads = a.sent('GET', read);
    await a.tick(SEND_LIMIT_MS);
    assert.ok(a.m.view().includes(PLAIN));
    assert.ok(a.sent('GET', read) > reads, 'read again');
    await a.tap(a.button(label));
    assert.equal(a.sent('DELETE', path), 2);
  });
}

test('a stage without an answer goes back to the stored one, and a later choice is sent', async (t) => {
  const a = await page(t, 'checks');
  const path = '/api/projects/p1';
  const radio = (value: string) => find(a.m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === value)!;
  const pick = async () => { await choose(radio('maintained')); await flush(); };
  a.hold(`PATCH ${path}`);
  a.freeze();
  await pick();
  assert.ok(a.m.view().includes('Saving…'));
  await a.tick(SEND_LIMIT_MS);
  assert.ok(a.m.view().includes(PLAIN));
  assert.ok(!a.m.view().includes('Saving…'));
  assert.equal(props(radio('development')).checked, true);
  await pick();
  assert.equal(a.sent('PATCH', path), 2);
});

test('an approval without an answer goes back to the stored list, and a later tick is sent', async (t) => {
  const a = await page(t, 'checks');
  const path = '/api/projects/p1/approvals';
  const box = () => find(find(a.m.box, (n) => n.nodeName === 'LABEL' && n.textContent === 'Every change')!, (n) => n.nodeName === 'INPUT')!;
  const tickIt = async () => { await act(async () => { props(box()).onChange({ target: { checked: true } }); }); await flush(); };
  a.hold(`PATCH ${path}`);
  a.freeze();
  await tickIt();
  assert.ok(a.m.view().includes('Saving…'));
  await a.tick(SEND_LIMIT_MS);
  assert.ok(a.m.view().includes(PLAIN));
  assert.ok(!a.m.view().includes('Saving…'));
  assert.equal(props(box()).checked, false);
  await tickIt();
  assert.equal(a.sent('PATCH', path), 2);
});

const SETTINGS_URL = '/api/loops/p1/settings';
const CONNECTION = words('setup_not_saved', { again: true, button: 'Next' }).plain;

/** The guided steps on "The goal", with the answer to the next change held or refused by the connection. */
async function onGoal(t: TestContext) {
  const a = await page(t, 'settings', { setup: 'guided' });
  const steps = () => find(a.m.box, (n) => n.nodeName === 'FORM')!;
  const next = () => a.submit(steps());
  const fast = async () => { await choose(find(a.m.box, (n) => n.nodeName === 'INPUT' && props(n).type === 'radio' && props(n).value === 'fast')!); await flush(); };
  await next();
  await a.m.settle();
  const alerts = () => (steps().all() as Node_[]).filter((n) => n.attributes.role === 'alert').map((n) => n.textContent);
  return { ...a, next, fast, alerts };
}

test('in the guided steps a goal without an answer shows this sentence beside Next, not the line about the connection', async (t) => {
  const a = await onGoal(t);
  a.hold(`PATCH ${SETTINGS_URL}`);
  a.freeze();
  await a.fast();
  await a.next();
  const reads = a.sent('GET', SETTINGS_URL);
  await a.tick(SEND_LIMIT_MS);
  assert.equal(a.alerts().length, 1);
  assert.ok(a.alerts()[0]!.startsWith(PLAIN), a.alerts()[0]);
  assert.ok(!a.m.view().includes('Check the connection'));
  assert.ok(a.sent('GET', SETTINGS_URL) > reads, 'read again');
  await a.fast();
  assert.equal(a.sent('PATCH', SETTINGS_URL), 2);
});

test('in the guided steps a dropped connection still shows the line about the connection and reads nothing again', async (t) => {
  const a = await onGoal(t);
  a.m.net.on(`PATCH ${SETTINGS_URL}`, () => { throw new TypeError('offline'); });
  const reads = a.sent('GET', SETTINGS_URL);
  await a.fast();
  await a.m.settle();
  await a.next();
  await a.m.settle();
  assert.deepEqual(a.alerts(), [CONNECTION]);
  assert.equal(a.sent('GET', SETTINGS_URL), reads);
});

test('a changed project detail without an answer keeps the typed text, marked as not saved', async (t) => {
  const a = await page(t, 'settings');
  a.hold('PATCH /api/projects/p1');
  await a.tap(a.button('Change the project details'));
  const name = () => a.control('Name', find(a.m.box, (n) => n.nodeName === 'SECTION' && n.textContent.includes('Close the project details'))!);
  a.freeze();
  await a.type(name(), 'App two');
  await act(async () => { props(name()).onBlur({}); });
  await flush();
  const reads = a.sent('GET', '/api/projects');
  await a.tick(SEND_LIMIT_MS);
  assert.ok(a.m.view().includes(PLAIN));
  assert.ok(a.m.view().includes(words('setting_not_saved').plain));
  assert.equal(props(name()).value, 'App two');
  assert.equal(a.sent('GET', '/api/projects') - reads, 1, 'read again, once');
});

test('an answer just before the limit counts as today', async (t) => {
  const a = await page(t, 'checks');
  a.hold(`POST ${AREAS}`);
  await a.tap(a.button('Add an area'));
  await a.type(a.control('Name', a.form('Add an area')), 'deploy scripts');
  await a.type(a.control('Files or folders', a.form('Add an area')), 'deploy/**');
  a.freeze();
  await a.tap(a.button('Add this area'));
  await a.tick(SEND_LIMIT_MS - 1);
  await act(async () => { a.answers.at(-1)!(new Response(JSON.stringify({ changeId: 'c1', note: { plain: 'Area added.' } }), { status: 200 })); });
  await flush();
  await a.tick(100);
  assert.ok(a.m.view().includes('Area added.'));
  assert.ok(byText(a.m.box, 'button', 'Undo'));
  assert.equal(a.form('Add an area'), undefined);
  assert.ok(!a.m.view().includes(PLAIN));
});
