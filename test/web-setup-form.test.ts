// The one settings model: what the schema declares, what the check accepts, and that the wizard and the page send the
// same change for the same input.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, filled, find, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import { SETUP, SETUP_KINDS, defaultsOf, isShown, validateChange, valueOf } from '../shared/setup-schema.ts';
import type { Choices, SettingsChange, SetupKind } from '../shared/setup-schema.ts';
import type { Mode } from '../shared/api.ts';

const { SettingsForm } = await import('../web/src/setup/SettingsForm.tsx');
const { Wizard } = await import('../web/src/setup/Wizard.tsx');

const CHOICES: Choices = {
  machines: [{ value: 'm1', label: 'This laptop' }],
  providers: [{ value: 'p1', label: 'Claude' }],
  presets: [{ value: 'team', label: 'Product team', help: 'Build features with review and testing.' }],
};

type View = 'wizard' | 'page';
interface Screen extends Mounted { sent: SettingsChange[]; done: () => number; store: (values: Record<string, unknown>) => Promise<void> }

async function screen(t: TestContext, view: View, kind: SetupKind, opts: { values?: Record<string, unknown>; mode?: Mode; answer?: (c: SettingsChange) => unknown } = {}): Promise<Screen> {
  const sent: SettingsChange[] = [];
  let done = 0;
  let values = opts.values ?? {};
  let redraw = () => {};
  const onChange = (change: SettingsChange) => { sent.push(change); return opts.answer?.(change); };
  const Host = () => {
    const [, set] = useState(0);
    redraw = () => set((n) => n + 1);
    return view === 'wizard'
      ? createElement(Wizard, { kind, values, choices: CHOICES, onChange, onDone: () => { done++; } })
      : createElement(SettingsForm, { kind, values, choices: CHOICES, onChange });
  };
  const { setMe } = await import('../web/src/lib/me.ts');
  // An earlier screen of the same test is still drawn: it hears of the reset here, inside act, and not from mount.
  await act(async () => setMe(null));
  const m = await mount(t, () => createElement(Host), { me: null });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: opts.mode ?? 'simple', setup: 'guided' }));
  return Object.assign(m, { sent, done: () => done, store: async (next: Record<string, unknown>) => { values = next; await act(async () => redraw()); } });
}

const all = (box: Node_) => box.all() as Node_[];
const groupNamed = (box: Node_, label: string) => find(box, (n) => n.nodeName === 'FIELDSET' && (n.all() as Node_[]).some((c) => c.nodeName === 'LEGEND' && c.textContent === label));
/** The text box, list or number with this label. */
function control(box: Node_, label: string): Node_ {
  const l = find(box, (n) => n.nodeName === 'LABEL' && n.textContent === label && 'for' in n.attributes);
  const c = l && find(box, (n) => n.attributes.id === l.attributes.for);
  assert.ok(c, `no control named "${label}"`);
  return c;
}
const has = (box: Node_, label: string) => !!find(box, (n) => (n.nodeName === 'LABEL' || n.nodeName === 'LEGEND') && n.textContent === label);

/** Changes a box or a list without leaving it. */
const type = async (m: Screen, label: string, value: string) => { const c = control(m.box, label); await act(async () => props(c).onChange({ target: { value }, currentTarget: c })); };
/** Types and leaves the box. */
const fill = async (m: Screen, label: string, value: string) => {
  await type(m, label, value);
  const c = control(m.box, label);
  await act(async () => props(c).onBlur({ target: c }));
};
const radio = (m: Screen, group: string, value: string | number) => {
  const g = groupNamed(m.box, group);
  assert.ok(g, `no group named "${group}"`);
  return choose(find(g, (n) => n.nodeName === 'INPUT' && props(n).value === String(value)));
};
const labelled = (m: Screen, label: string) => find(m.box, (n) => n.attributes['aria-label'] === label)!;
const next = async (m: Screen) => { const f = find(m.box, (n) => n.nodeName === 'FORM'); await act(async () => props(f).onSubmit({ preventDefault() {} })); };
const stepLine = (m: Screen) => /Step \d+ of \d+/.exec(m.view())?.[0];

/** Fills in one kind the way a person would, step by step. `step` moves the wizard on; the page has everything already. */
const SCRIPTS: Record<SetupKind, { run: (m: Screen, step: () => Promise<void>) => Promise<void>; expected: SettingsChange[] }> = {
  project: {
    async run(m, step) {
      await fill(m, 'Where is the code?', '  https://github.com/someone/thing  '); await step();
      await fill(m, 'Name', 'Thing'); await step();
      await type(m, 'Runs on', 'm1'); await step();
      await radio(m, 'How careful should the loop be?', 'maintained'); await step();
    },
    expected: [{ repo_url: 'https://github.com/someone/thing' }, { name: 'Thing' }, { machine_id: 'm1' }, { stage: 'maintained' }],
  },
  loop: {
    async run(m, step) {
      await radio(m, 'Preset', 'team'); await step();
      await radio(m, 'What matters most for this loop?', 'fast'); await fill(m, 'Finish by', '2999-03-05'); await step();
      await fill(m, 'Engineers at most', '4'); await step();
    },
    expected: [{ preset_id: 'team' }, { goal: 'fast' }, { finish_by: new Date(2999, 2, 5, 23, 59, 59, 999).getTime() }, { engineers_max: 4 }],
  },
  person: {
    async run(m, step) {
      await type(m, 'Start from', 'security-auditor'); await fill(m, 'What should this person do?', 'Check every change.'); await step();
      await fill(m, 'Name', 'Sec'); await step();
      await radio(m, 'May', 'tasks'); await step();
      await type(m, 'Runs', 'every_n_merges'); await fill(m, 'How many between runs', '8'); await step();
      await type(m, 'How strong a model', 'strong'); await type(m, 'AI provider', 'p1'); await step();
      await type(m, 'Share of the spend', '10'); await step();
    },
    expected: [
      { template: 'security-auditor' }, { job_line: 'Check every change.' }, { name: 'Sec' }, { may: 'tasks' },
      { runs: 'every_n_merges', runs_arg: 5 }, { runs_arg: 8 }, { model_tier: 'strong' }, { provider_id: 'p1' }, { spend_share: 10 },
    ],
  },
  preset: {
    async run(m, step) {
      await fill(m, 'Name', 'Small crew'); await fill(m, 'What it is for', 'Two hands'); await step();
      for (const who of ['lead', 'engineer']) await act(async () => props(labelled(m, 'Add a person')).onChange({ target: { value: who } }));
      await act(async () => props(labelled(m, 'How many: Engineer')).onChange({ target: { value: '2' } }));
      await step();
    },
    expected: [
      { name: 'Small crew' }, { line: 'Two hands' }, { people: [{ template: 'lead', count: 1 }] },
      { people: [{ template: 'lead', count: 1 }, { template: 'engineer', count: 1 }] },
      { people: [{ template: 'lead', count: 1 }, { template: 'engineer', count: 2 }] },
    ],
  },
};

for (const kind of SETUP_KINDS) {
  test(`${kind}: the same input gives the same change from the wizard and the page`, async (t) => {
    const { run, expected } = SCRIPTS[kind];
    const wizard = await screen(t, 'wizard', kind);
    await run(wizard, () => next(wizard));
    assert.deepEqual(wizard.sent, expected);
    assert.equal(wizard.done(), 1, 'the last step finishes');
    const page = await screen(t, 'page', kind);
    await run(page, async () => {});
    assert.deepEqual(page.sent, wizard.sent);
    // What was sent is what the server's check accepts, unchanged.
    for (const change of page.sent) assert.deepEqual(validateChange(kind, change, { choices: CHOICES }), { ok: true, change });
  });
}

test('wizard: one step at a time with Back, Next and "Step n of m", and one filled button', async (t) => {
  const m = await screen(t, 'wizard', 'project');
  assert.equal(stepLine(m), 'Step 1 of 4');
  assert.ok(has(m.box, 'Where is the code?'));
  assert.equal(has(m.box, 'Name'), false);
  assert.ok('disabled' in byText(m.box, 'button', 'Back')!.attributes);
  assert.deepEqual(filled(m.box).map((n) => n.textContent), ['Next']);
  await fill(m, 'Where is the code?', '/srv/thing');
  await next(m);
  assert.equal(stepLine(m), 'Step 2 of 4');
  await press(byText(m.box, 'button', 'Back'));
  assert.equal(stepLine(m), 'Step 1 of 4');
  assert.equal(props(control(m.box, 'Where is the code?')).value, '/srv/thing');
  assert.deepEqual(m.sent, [{ repo_url: '/srv/thing' }], 'going back and forth sends nothing twice');
});

test('wizard: Next stays until what is needed is filled in, and says why', async (t) => {
  const m = await screen(t, 'wizard', 'project');
  await next(m);
  assert.equal(stepLine(m), 'Step 1 of 4');
  assert.match(m.view(), /Fill this in\./);
  assert.deepEqual(m.sent, []);
  assert.equal(m.done(), 0);
});

test('wizard: Enter in a box applies what is typed, once, and moves on', async (t) => {
  const m = await screen(t, 'wizard', 'project');
  await type(m, 'Where is the code?', '/srv/thing');
  const box = control(m.box, 'Where is the code?');
  // A browser sends both before the screen is drawn again.
  await act(async () => { props(box).onKeyDown({ key: 'Enter' }); props(find(m.box, (n) => n.nodeName === 'FORM')).onSubmit({ preventDefault() {} }); });
  assert.deepEqual(m.sent, [{ repo_url: '/srv/thing' }]);
  assert.equal(stepLine(m), 'Step 2 of 4');
});

test('page: every section of the kind, and typed text is applied with Enter, not while typing', async (t) => {
  for (const kind of SETUP_KINDS) {
    const m = await screen(t, 'page', kind);
    assert.deepEqual(all(m.box).filter((n) => n.nodeName === 'H2').map((n) => n.textContent), SETUP[kind].sections.map((s) => s.title));
  }
  const m = await screen(t, 'page', 'preset');
  await type(m, 'Name', 'Mine');
  assert.deepEqual(m.sent, []);
  await act(async () => props(control(m.box, 'Name')).onKeyDown({ key: 'Enter' }));
  assert.deepEqual(m.sent, [{ name: 'Mine' }]);
});

test('Simple: advanced fields wait behind "More settings"; Advanced shows them', async (t) => {
  for (const view of ['page', 'wizard'] as const) {
    const simple = await screen(t, view, 'project');
    assert.equal(has(simple.box, 'Main line'), false, view);
    await press(byText(simple.box, 'button', 'More settings'));
    assert.ok(has(simple.box, 'Main line') && has(simple.box, 'Release branch'), view);
    await press(byText(simple.box, 'button', 'Fewer settings'));
    assert.equal(has(simple.box, 'Main line'), false, view);
    const advanced = await screen(t, view, 'project', { mode: 'advanced' });
    assert.ok(has(advanced.box, 'Main line'), view);
    assert.equal(byText(advanced.box, 'button', 'More settings'), undefined, view);
  }
});

test('a field shows only while it applies, and a number in a choice follows its field', async (t) => {
  const m = await screen(t, 'page', 'loop');
  assert.ok(has(m.box, 'Share of the week it may use'));
  assert.equal(has(m.box, 'Finish by'), false);
  await radio(m, 'What matters most for this loop?', 'fast');
  assert.ok(has(m.box, 'Finish by'));
  assert.equal(has(m.box, 'Share of the week it may use'), false);

  const p = await screen(t, 'page', 'person', { values: { runs: 'every_n_merges' } });
  assert.match(p.view(), /After every 5 merges/);
  await fill(p, 'How many between runs', '9');
  assert.match(p.view(), /After every 9 merges/);
});

test('a stored null shows the default, which can then be saved', async (t) => {
  for (const view of ['page', 'wizard'] as const) {
    const m = await screen(t, view, 'person', { values: { job_line: 'Check.', name: 'Sec', runs: 'always', runs_arg: null } });
    if (view === 'wizard') for (let i = 0; i < 3; i++) await next(m);
    assert.match(m.view(), /After every 5 merges/, view);
    assert.doesNotMatch(m.view(), /null/, view);
    await type(m, 'Runs', 'every_n_merges');
    assert.equal(props(control(m.box, 'How many between runs')).value, '5', view);
    assert.deepEqual(m.sent, [{ runs: 'every_n_merges', runs_arg: 5 }], view);
  }
  const chosen = await screen(t, 'page', 'person', { values: { runs: 'every_n_merges', runs_arg: null } });
  assert.equal(props(control(chosen.box, 'How many between runs')).value, '5');
  await fill(chosen, 'How many between runs', '5');
  assert.deepEqual(chosen.sent, [{ runs_arg: 5 }], 'typing the number that is shown saves it');
});

test('a number of minutes is never read as a number of merges', async (t) => {
  const values = { runs: 'every_minutes', runs_arg: 30 };
  const m = await screen(t, 'page', 'person', { values });
  assert.match(m.view(), /After every 5 merges/);
  assert.doesNotMatch(m.view(), /After every 30 merges/);
  await type(m, 'Runs', 'every_n_merges');
  assert.deepEqual(m.sent, [{ runs: 'every_n_merges', runs_arg: 5 }]);
  assert.equal(props(control(m.box, 'How many between runs')).value, '5');

  const failed = await screen(t, 'page', 'person', { values, answer: () => Promise.resolve(false) });
  await type(failed, 'Runs', 'every_n_merges');
  await failed.settle();
  assert.equal(props(control(failed.box, 'Runs')).value, 'every_minutes');
  assert.equal(props(control(failed.box, 'How many between runs')).value, '30', 'both halves come back');
});

test('a number of merges is never read as a number of minutes, whatever was stored', async (t) => {
  for (const view of ['page', 'wizard'] as const) {
    for (const stored of [{ runs: 'every_n_merges', runs_arg: 100 }, { runs: 'every_n_merges', runs_arg: 1 }, { runs: 'every_n_merges', runs_arg: null }, { runs: 'always', runs_arg: 100 }]) {
      const at = `${view} ${JSON.stringify(stored)}`;
      const m = await screen(t, view, 'person', { values: { job_line: 'Check.', name: 'Sec', ...stored } });
      if (view === 'wizard') for (let i = 0; i < 3; i++) await next(m);
      await type(m, 'Runs', 'every_minutes');
      assert.deepEqual(m.sent, [{ runs: 'every_minutes', runs_arg: 5 }], at);
      assert.equal(props(control(m.box, 'How many between runs')).value, '5', at);
    }
  }
  // Half-typed merges do not turn into minutes either.
  const typing = await screen(t, 'page', 'person', { values: { runs: 'every_n_merges', runs_arg: 100 } });
  await type(typing, 'How many between runs', '80');
  await type(typing, 'Runs', 'every_minutes');
  assert.equal(props(control(typing.box, 'How many between runs')).value, '5');
  // A choice without a number sends only itself.
  const daily = await screen(t, 'page', 'person', { values: { runs: 'every_n_merges', runs_arg: 100 } });
  await type(daily, 'Runs', 'daily');
  assert.deepEqual(daily.sent, [{ runs: 'daily' }]);
});

test('changing the goal and back keeps the day and the share that were set', async (t) => {
  const finish_by = new Date(2999, 2, 5, 23, 59, 59, 999).getTime();
  const m = await screen(t, 'page', 'loop', { values: { goal: 'fast', finish_by, week_share: 75 } });
  await radio(m, 'What matters most for this loop?', 'steady');
  assert.equal(props(control(m.box, 'Share of the week it may use')).value, '75');
  await radio(m, 'What matters most for this loop?', 'fast');
  assert.equal(props(control(m.box, 'Finish by')).value, '2999-03-05');
  assert.deepEqual(m.sent, [{ goal: 'steady' }, { goal: 'fast' }]);
});

test('stored values are shown in the units a person reads, and a value outside the choices is kept', async (t) => {
  const m = await screen(t, 'page', 'loop', { mode: 'advanced', values: { batch_age_s: 5400, week_share: 40 } });
  assert.equal(props(control(m.box, 'Hours between full test runs')).value, '1.5');
  assert.equal(props(control(m.box, 'Share of the week it may use')).value, '40');
  assert.match(m.view(), /40%/);
  await fill(m, 'Hours between full test runs', '2');
  assert.deepEqual(m.sent, [{ batch_age_s: 7200 }]);
  await fill(m, 'Hours between full test runs', '0');
  assert.match(m.view(), /batch_age_s: 0 is below 3600/);
  assert.equal(m.sent.length, 1);
});

test('a refused value is not sent: plain words in Simple, the technical ones in Advanced', async (t) => {
  for (const [mode, words] of [['simple', /Enter 20 or less\./], ['advanced', /engineers_max: 99 is above 20/]] as const) {
    const m = await screen(t, 'page', 'loop', { mode });
    await fill(m, 'Engineers at most', '99');
    assert.match(m.view(), words);
    assert.equal(props(control(m.box, 'Engineers at most')).value, '99', 'what was typed stays, to be corrected');
    assert.deepEqual(m.sent, []);
  }
});

test('something wrong behind "More settings" is never hidden', async (t) => {
  const m = await screen(t, 'wizard', 'project');
  await fill(m, 'Where is the code?', '/srv/thing');
  await press(byText(m.box, 'button', 'More settings'));
  await fill(m, 'Main line', 'two words');
  assert.equal(byText(m.box, 'button', 'Fewer settings'), undefined);
  assert.ok(has(m.box, 'Main line'));
  await next(m);
  assert.equal(stepLine(m), 'Step 1 of 4');
});

test('wizard: a field that no longer applies does not hold Next, even with something wrong in it', async (t) => {
  const m = await screen(t, 'wizard', 'loop');
  await next(m);
  await radio(m, 'What matters most for this loop?', 'fast');
  await fill(m, 'Finish by', '2001-01-01');
  assert.match(m.view(), /Pick today or a later day\./);
  await radio(m, 'What matters most for this loop?', 'steady');
  await next(m);
  assert.equal(stepLine(m), 'Step 3 of 3');
  assert.deepEqual(m.sent, [{ goal: 'fast' }, { goal: 'steady' }]);
});

test('preset: the last person cannot be removed, and it says why', async (t) => {
  const m = await screen(t, 'page', 'preset', { values: { people: [{ template: 'lead', count: 1 }] } });
  await press(labelled(m, 'Remove Lead'));
  assert.match(m.view(), /Add at least one person\./);
  assert.ok(labelled(m, 'How many: Lead'));
  assert.deepEqual(m.sent, []);
});

test('a save that fails brings the stored value back, and so does Undo', async (t) => {
  for (const answer of [() => false, () => Promise.resolve(false), () => Promise.reject(new Error('offline'))]) {
    const m = await screen(t, 'page', 'loop', { values: { engineers_max: 2 }, answer });
    await fill(m, 'Engineers at most', '4');
    await m.settle();
    assert.equal(props(control(m.box, 'Engineers at most')).value, '2');
  }
  const m = await screen(t, 'page', 'loop', { values: { engineers_max: 2 } });
  await fill(m, 'Engineers at most', '4');
  assert.equal(props(control(m.box, 'Engineers at most')).value, '4', 'applied at once');
  await m.store({ engineers_max: 4 });
  await m.store({ engineers_max: 2 });
  assert.equal(props(control(m.box, 'Engineers at most')).value, '2');
});

test('schema: every field is placed, every step asks something without "More settings", and the words are plain', () => {
  for (const kind of SETUP_KINDS) {
    const { steps, sections, fields } = SETUP[kind];
    assert.equal(new Set(fields.map((f) => f.key)).size, fields.length, `${kind}: keys are unique`);
    for (const f of fields) {
      assert.ok(steps.some((s) => s.id === f.step), `${kind}.${f.key}: step`);
      assert.ok(sections.some((s) => s.id === f.section), `${kind}.${f.key}: section`);
      assert.ok(f.label && f.help, `${kind}.${f.key}: words`);
      if (f.showIf) assert.ok(fields.some((x) => x.key === f.showIf!.key), `${kind}.${f.key}: showIf`);
      if (f.perChoice) assert.ok(f.showIf, `${kind}.${f.key}: perChoice needs the choice in showIf`);
      for (const o of f.options ?? []) {
        for (const [, named] of o.label.matchAll(/\{(\w+)\}/g)) {
          const number = fields.find((x) => x.key === named);
          assert.ok(number?.perChoice && number.showIf?.key === f.key && number.showIf.in.includes(o.value), `${kind}.${f.key}: {${named}} is a number of that choice`);
        }
      }
      const words = [f.label, f.help, f.empty, ...(f.options ?? []).flatMap((o) => [o.label, o.help])].join(' ');
      assert.doesNotMatch(words, /\b(oracle|gate|lane|runner)\b/i, `${kind}.${f.key}`);
      // A default nobody has to type over is one the check accepts.
      if (!f.validation.required) assert.equal(validateChange(kind, { [f.key]: f.default }, { choices: CHOICES }).ok, true, `${kind}.${f.key}: default`);
    }
    for (const s of steps) assert.ok(fields.some((f) => f.step === s.id && !f.advanced), `${kind}: step ${s.id}`);
    assert.deepEqual(JSON.parse(JSON.stringify(SETUP[kind])), SETUP[kind], `${kind}: can be sent as JSON`);
    assert.deepEqual(Object.keys(defaultsOf(kind)), fields.map((f) => f.key));
  }
  const finish = SETUP.loop.fields.find((f) => f.key === 'finish_by')!;
  assert.equal(isShown('loop', finish, {}), false);
  assert.equal(isShown('loop', finish, { goal: 'fast' }), true);
  const arg = SETUP.person.fields.find((f) => f.key === 'runs_arg')!;
  assert.equal(valueOf(arg, { runs_arg: null }), 5);
  const release = SETUP.project.fields.find((f) => f.key === 'release_branch')!;
  assert.equal(valueOf(release, { release_branch: null }), null);
});

const refused = (kind: SetupKind, change: unknown, now?: number) => {
  const r = validateChange(kind, change, { choices: CHOICES, now });
  if (r.ok) return 'accepted';
  for (const p of Object.values(r.errors)) assert.ok(p.code && p.tech && p.plain, 'a code and both wordings');
  return Object.values(r.errors).map((p) => p.code).join(',');
};

test('check: only the keys given, trimmed, with empty meaning none', () => {
  assert.deepEqual(validateChange('project', {}), { ok: true, change: {} });
  assert.deepEqual(validateChange('project', { release_branch: ' ' }), { ok: true, change: { release_branch: null } });
  assert.deepEqual(validateChange('project', { owner_only_paths: [' docs/ ', '', 'AGENTS.md'] }), { ok: true, change: { owner_only_paths: ['docs/', 'AGENTS.md'] } });
});

test('check: what is refused', () => {
  const cases: [SetupKind, unknown, string][] = [
    ['project', null, 'setup_not_a_change'],
    ['project', ['name'], 'setup_not_a_change'],
    ['project', { nope: 1 }, 'setup_unknown_field'],
    ['project', JSON.parse('{"__proto__": 1}'), 'setup_unknown_field'],
    ['project', { name: '  ' }, 'setup_required'],
    ['project', { name: 4 }, 'setup_wrong_type'],
    ['project', { name: 'x'.repeat(61) }, 'setup_too_long'],
    ['project', { stage: 'wild' }, 'setup_not_an_option'],
    ['project', { machine_id: 'gone' }, 'setup_not_an_option'],
    ['project', { owner_only_paths: ['../secrets'] }, 'setup_bad_path'],
    ['project', { owner_only_paths: 'docs' }, 'setup_wrong_type'],
    ['loop', { week_share: '50' }, 'setup_not_an_option'],
    ['loop', { engineers_max: 1.5 }, 'setup_not_whole'],
    ['loop', { max_attempts: 0 }, 'setup_too_small'],
    ['person', { working: 'yes' }, 'setup_wrong_type'],
    ['person', { may: null }, 'setup_wrong_type'],
    ['preset', { people: [] }, 'setup_required'],
    ['preset', { people: [{ template: 'wizard', count: 1 }] }, 'setup_bad_team'],
    ['preset', { people: [{ template: 'lead', count: 0 }] }, 'setup_bad_team'],
    ['preset', { people: [{ template: 'lead', count: 1 }, { template: 'lead', count: 1 }] }, 'setup_bad_team'],
    ['preset', { people: [null] }, 'setup_bad_team'],
  ];
  for (const [kind, change, code] of cases) assert.equal(refused(kind, change), code, JSON.stringify(change));
  assert.equal(refused('loop', { finish_by: 999 }, 1000), 'setup_past_date');
  assert.equal(refused('loop', { finish_by: 'soon' }), 'setup_bad_date');
});

test('check: a repository address never carries a secret or a command', () => {
  const secret = ['https://user:pw@example.com/r.git', 'https://sometoken@example.com/r.git', 'ssh://git:pw@example.com/r', 'https://example.com/r?access_token=abc'];
  for (const repo_url of secret) assert.equal(refused('project', { repo_url }), 'setup_secret_in_address', repo_url);
  for (const repo_url of ['ext::sh -c whoami', '--upload-pack=x', 'ssh://-oProxyCommand=x/r', 'thing', 'git@host::cmd']) assert.equal(refused('project', { repo_url }), 'setup_bad_address', repo_url);
  for (const repo_url of ['https://example.com/r.git', 'git@example.com:me/r.git', 'ssh://git@example.com/r', '/home/me/a folder', '~/work/r']) assert.equal(refused('project', { repo_url }), 'accepted', repo_url);
});

test('check: branch names git would refuse', () => {
  for (const main_branch of ['-x', 'a b', 'a..b', 'a/', 'a.lock', '@', 'a~1', '.a', 'a/.b', 'a@{1']) assert.equal(refused('project', { main_branch }), 'setup_bad_branch', main_branch);
  for (const main_branch of ['main', 'release/1.2', 'feature/a-b_c']) assert.equal(refused('project', { main_branch }), 'accepted', main_branch);
});
