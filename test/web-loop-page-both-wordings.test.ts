// The rest of the Loop page shows both wordings of a refusal or a failed read: people, rules, sensitive areas, your own
// presets and the project's details. The mode's own wording comes first, one press shows the other, and a refusal without
// a technical text is one sentence. The rule form's own sentences have no wording button.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { byText, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';

const { LoopChecksScreen, LoopSettingsScreen, LoopTeamScreen } = await import('../web/src/screens/loop/LoopScreen.tsx');
const { RuleForm } = await import('../web/src/screens/loop/RuleForm.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { ApiError, BAD_ANSWER } = await import('../web/src/lib/api.ts');
const { setMe } = await import('../web/src/lib/me.ts');

const PLAIN = 'That cannot be changed while the loop is busy.';
const TECH = 'loop_busy: attempt 7 holds the project row';
const OFFLINE = "Can't reach VibMngr right now. Check your connection, then try again.";
const MODES = ['simple', 'advanced'] as const;
const PAGES = { team: LoopTeamScreen, checks: LoopChecksScreen, settings: LoopSettingsScreen };
type PageName = keyof typeof PAGES;
const refuse = () => json(409, { error: PLAIN, tech: TECH });

const person = { id: 'u1', template: 'engineer', name: 'Ada', jobLine: 'Builds.', instructions: '', may: 'write', runs: 'per_task', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 50, count: 1, working: true, sort: 1 };
const rule = (id: string, label: string) => ({ id, labelPlain: label, labelTech: `${id} tech`, match: {}, personId: 'u1', tier: null, thenPersonId: null });
const stored = { repo_url: 'https://example.test/app.git', main_branch: 'main', release_branch: null, name: 'App', machine_id: 'm1', stage: 'development', owner_only_paths: [] };
const READS: Record<string, object> = {
  '/api/projects': { projects: [{ id: 'p1', setup_state: 'ready', values: stored }], choices: { machines: [{ value: 'm1', label: 'Laptop' }] } },
  '/api/projects/p1/rules': { rules: [rule('r1', 'First rule'), rule('r2', 'Second rule')] },
  '/api/projects/p1/areas': { areas: [{ id: 'a1', name: 'login', globs: ['src/auth/**'] }] },
  '/api/projects/p1/people': { people: [person], choices: { providers: [] } },
  '/api/presets': { presets: [{ id: 'own', name: 'Night crew', line: '', people: 'Lead', usedBy: [] }] },
};

async function screen(t: TestContext, mode: Mode, page: PageName, routes: Record<string, () => Response | object> = {}) {
  let show: (on: boolean) => void = () => {};
  const router = createMemoryRouter([{ path: `/loop/:project/${page}`, element: createElement(Fragment, null, createElement(PAGES[page]), createElement(ToastHost)) }], { initialEntries: [`/loop/p1/${page}`] });
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  for (const [url, body] of Object.entries(READS)) m.net.on(`GET ${url}`, () => body);
  for (const [key, answer] of Object.entries(routes)) m.net.on(key, answer);
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); show(true); });
  await m.settle();
  return m;
}

const all = (box: Node_) => box.all() as Node_[];
const labelled = (m: Mounted, label: string) => find(m.box, (n) => n.attributes['aria-label'] === label)!;
const formOf = (m: Mounted, name: string) => find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === name)!;
const alertIn = (box: Node_) => find(box, (n) => n.attributes.role === 'alert')!;
const fieldIn = (box: Node_, label: string) => {
  const id = find(box, (n) => n.nodeName === 'LABEL' && n.textContent === label)!.attributes.for;
  return find(box, (n) => n.attributes.id === id)!;
};
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const messages = (m: Mounted) => all(m.box).filter((n) => (n.attributes.role === 'alert' || n.attributes.role === 'status') && !!find(n, (b) => b.attributes['aria-label'] === 'Dismiss'));
const message = (m: Mounted) => { const list = messages(m); assert.equal(list.length, 1, 'one message'); return list[0]!; };
const wording = (n: Node_) => find(n, (b) => b.nodeName === 'BUTTON' && /^(Show|Hide) /.test(b.textContent));
const other = (n: Node_) => find(n, (b) => 'data-other' in b.attributes);

/** `box()` holds both wordings: the mode's own one is there, the other only after one press. */
async function both(box: () => Node_, mode: Mode) {
  const [first, second] = mode === 'simple' ? [PLAIN, TECH] : [TECH, PLAIN];
  assert.ok(box().textContent.includes(first), 'the mode\'s own wording');
  assert.equal(box().textContent.includes(second), false, 'the other is not shown yet');
  const open = wording(box())!;
  assert.equal(open.textContent, mode === 'simple' ? 'Show technical detail' : 'Show plain wording');
  await press(open);
  assert.equal(other(box())?.textContent, second);
}
/** One sentence and no wording button. */
function one(box: Node_, sentence: string) {
  assert.ok(box.textContent.includes(sentence), sentence);
  assert.equal(wording(box), undefined);
}

interface Place {
  name: string;
  page: PageName;
  write: string;
  act: (m: Mounted) => Promise<void>;
  /** Where the refusal is said. */
  box: (m: Mounted) => Node_;
  /** What stays, or goes back, after a refusal. */
  kept?: (m: Mounted) => void;
}
const submit = async (m: Mounted, label: string) => { await press(byText(m.box, 'button', label)); await m.settle(); };
const openOnce = async (m: Mounted, form: string, opener: string) => { if (!formOf(m, form)) await press(byText(m.box, 'button', opener)); };

const PLACES: Place[] = [
  {
    name: 'a change to a person', page: 'team', write: 'PATCH /api/people/u1', box: message,
    act: async (m) => { await act(async () => { props(labelled(m, 'Working: Ada')).onChange({ target: { checked: false } }); }); await m.settle(); },
    kept: (m) => assert.equal(props(labelled(m, 'Working: Ada')).checked, true),
  },
  {
    name: 'adding a person', page: 'team', write: 'POST /api/projects/p1/people', box: message,
    act: async (m) => {
      if (!formOf(m, 'Add a person')) {
        await press(byText(m.box, 'button', 'Add a person'));
        await press(byText(m.box, 'button', 'Security auditor'));
      }
      await submit(m, 'Add this person');
    },
    kept: (m) => assert.ok(formOf(m, 'Add a person')),
  },
  { name: 'moving a rule', page: 'team', write: 'POST /api/rules/r1/move', box: message, act: async (m) => { await press(labelled(m, 'Move down: First rule')); await m.settle(); } },
  { name: 'removing a rule', page: 'team', write: 'DELETE /api/rules/r1', box: message, act: async (m) => { await press(labelled(m, 'Remove: First rule')); await m.settle(); } },
  { name: 'removing an area', page: 'checks', write: 'DELETE /api/areas/a1', box: message, act: async (m) => { await press(labelled(m, 'Remove: login')); await m.settle(); } },
  {
    name: 'adding an area', page: 'checks', write: 'POST /api/projects/p1/areas', box: message,
    act: async (m) => {
      if (!formOf(m, 'Add an area')) {
        await press(byText(m.box, 'button', 'Add an area'));
        await type(fieldIn(formOf(m, 'Add an area'), 'Name'), 'money');
        await type(fieldIn(formOf(m, 'Add an area'), 'Files or folders'), 'src/pay/**');
      }
      await submit(m, 'Add this area');
    },
    kept: (m) => assert.equal(props(fieldIn(formOf(m, 'Add an area'), 'Name')).value, 'money'),
  },
  {
    name: 'saving a rule', page: 'team', write: 'POST /api/projects/p1/rules', box: (m) => alertIn(formOf(m, 'Add a rule')),
    act: async (m) => {
      await openOnce(m, 'Add a rule', 'Add a rule');
      await type(fieldIn(formOf(m, 'Add a rule'), 'Give it to'), 'u1');
      await submit(m, 'Add this rule');
    },
    kept: (m) => assert.equal(props(fieldIn(formOf(m, 'Add a rule'), 'Give it to')).value, 'u1'),
  },
  {
    name: 'saving a preset', page: 'team', write: 'POST /api/projects/p1/presets', box: (m) => alertIn(formOf(m, 'Save this setup as my preset')),
    act: async (m) => {
      await openOnce(m, 'Save this setup as my preset', 'Save this setup as my preset');
      await type(fieldIn(formOf(m, 'Save this setup as my preset'), 'Name'), 'Mine');
      await submit(m, 'Save preset');
    },
    kept: (m) => assert.equal(props(fieldIn(formOf(m, 'Save this setup as my preset'), 'Name')).value, 'Mine'),
  },
  { name: 'removing a preset', page: 'team', write: 'DELETE /api/presets/own', box: message, act: async (m) => { await press(labelled(m, 'Remove preset Night crew')); await m.settle(); } },
  {
    name: 'the project\'s details', page: 'settings', write: 'PATCH /api/projects/p1', box: message,
    act: async (m) => {
      if (!byText(m.box, 'button', 'Close the project details')) await press(byText(m.box, 'button', 'Change the project details'));
      await m.settle();
      const name = () => fieldIn(m.box, 'Name');
      await type(name(), 'Other');
      await act(async () => { props(name()).onBlur({}); });
      await m.settle();
    },
    kept: (m) => assert.equal(props(fieldIn(m.box, 'Name')).value, 'Other'),
  },
];

for (const p of PLACES) {
  for (const mode of MODES) {
    test(`${p.name}, ${mode}: a refusal has both wordings`, async (t) => {
      const m = await screen(t, mode, p.page, { [p.write]: refuse });
      await p.act(m);
      p.kept?.(m);
      await both(() => p.box(m), mode);
    });

    test(`${p.name}, ${mode}: without a technical text, or with no connection, it is one sentence`, async (t) => {
      let answer: () => Response = () => json(409, { error: PLAIN });
      const m = await screen(t, mode, p.page, { [p.write]: () => answer() });
      await p.act(m);
      one(p.box(m), PLAIN);
      const dismiss = find(m.box, (b) => b.attributes['aria-label'] === 'Dismiss');
      if (dismiss) await press(dismiss);
      answer = () => { throw new Error('the line is down'); };
      await p.act(m);
      one(p.box(m), OFFLINE);
    });
  }
}

const READ_FAILS = [
  ['the rules', 'team', '/api/projects/p1/rules', 'The rules cannot be read.'],
  ['the sensitive areas', 'checks', '/api/projects/p1/areas', 'The sensitive areas cannot be read.'],
  ['the people', 'team', '/api/projects/p1/people', 'The people cannot be read.'],
] as const;
const readBox = (m: Mounted, heading: string) => all(m.box).find((n) => n.attributes.role === 'alert' && n.textContent.startsWith(heading))!;
/** "Your presets cannot be read." with its reason and "Check again". It is no alert. */
const presetsBox = (m: Mounted) => find(m.box, (n) => n.nodeName === 'DIV' && n.childNodes.some((c) => (c as Node_).textContent === 'Your presets cannot be read.'))!;

for (const mode of MODES) {
  for (const [name, page, url, heading] of READ_FAILS) {
    test(`${name} not read, ${mode}: both wordings, or one sentence`, async (t) => {
      const m = await screen(t, mode, page, { [`GET ${url}`]: refuse });
      await both(() => readBox(m, heading), mode);
    });
    test(`${name} not read, ${mode}: without a technical text it is one sentence`, async (t) => {
      const m = await screen(t, mode, page, { [`GET ${url}`]: () => json(500, { error: PLAIN }) });
      one(readBox(m, heading), PLAIN);
    });
  }

  test(`presets not read, ${mode}: both wordings between the line and "Check again"`, async (t) => {
    const m = await screen(t, mode, 'team', { 'GET /api/presets': refuse });
    const text = presetsBox(m).textContent;
    assert.ok(text.startsWith('Your presets cannot be read.') && text.endsWith('Check again'), text);
    await both(() => presetsBox(m), mode);
  });

  test(`presets not read, ${mode}: without a technical text, or with no connection, one sentence`, async (t) => {
    let answer: () => Response = () => json(500, { error: PLAIN });
    const m = await screen(t, mode, 'team', { 'GET /api/presets': () => answer() });
    one(presetsBox(m), PLAIN);
    answer = () => { throw new Error('the line is down'); };
    await submit(m, 'Check again');
    one(presetsBox(m), OFFLINE);
  });
}

test('the same preset refusal twice takes the keyboard both times', async (t) => {
  const m = await screen(t, 'simple', 'team', { 'POST /api/projects/p1/presets': refuse });
  const p = PLACES.find((x) => x.name === 'saving a preset')!;
  const focused = () => (m.box.ownerDocument as any).activeElement as Node_;
  await p.act(m);
  assert.ok(focused() === p.box(m));
  await act(async () => { (fieldIn(formOf(m, 'Save this setup as my preset'), 'Name') as any).focus(); });
  await p.act(m);
  assert.ok(focused() === p.box(m), 'again on the refusal');
});

for (const mode of MODES) {
  test(`the rule form's own sentences have no wording button, ${mode}`, async (t) => {
    const m = await screen(t, mode, 'team', { 'GET /api/projects/p1/areas': () => ({ areas: [] }) });
    await press(byText(m.box, 'button', 'Add a rule'));
    const form = () => formOf(m, 'Add a rule');
    const says = async (sentence: string) => {
      await submit(m, 'Add this rule');
      assert.equal(alertIn(form()).textContent, sentence);
      assert.equal(wording(form()), undefined);
    };
    await says('Choose who gets the task.');
    await type(fieldIn(form(), 'When'), 'area');
    await says('Choose which sensitive area.');
    await type(fieldIn(form(), 'When'), 'failed');
    await type(fieldIn(form(), 'How many times'), '');
    await says('Write how many times, as a whole number from 1.');
    await type(fieldIn(form(), 'When'), 'words');
    await says('Write at least one word, separated by commas.');
  });

  test(`areas not read: the rule form's sentence has no wording button, ${mode}`, async (t) => {
    const m = await screen(t, mode, 'team', { 'GET /api/projects/p1/areas': refuse });
    await press(byText(m.box, 'button', 'Add a rule'));
    await type(fieldIn(formOf(m, 'Add a rule'), 'When'), 'area');
    await submit(m, 'Add this rule');
    const alert = alertIn(formOf(m, 'Add a rule'));
    assert.equal(alert.textContent, 'The sensitive areas cannot be read, so none can be chosen. Press "Try again" under "Which area".');
    assert.equal(wording(alert), undefined);
  });

  test(`a save that throws shows both wordings in the rule form, ${mode}`, async (t) => {
    let thrown: Error = new ApiError(409, { error: PLAIN, tech: TECH });
    const onSave = () => Promise.reject(thrown);
    const m = await mount(t, () => createElement(RuleForm, { rule: rule('r1', 'First rule'), people: [person], areas: [], onSave, onClose: () => {} }));
    await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'all' }); });
    const alert = () => alertIn(m.box);
    await submit(m, 'Save this rule');
    await both(alert, mode);
    thrown = new Error('not for people');
    await submit(m, 'Save this rule');
    one(alert(), BAD_ANSWER);
    assert.equal(alert().textContent, BAD_ANSWER);
  });
}
