// A long list of cards shows three, one marked "Suggested", and the rest behind "Show all" (docs/UX.md, "Choices"):
// the same on the settings page and in the wizard.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { byText, choose, createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { SETUP } from '../shared/setup-schema.ts';
import type { Choices, SettingsChange, SetupKind } from '../shared/setup-schema.ts';
import type { Mode } from '../shared/api.ts';

const { SettingsForm } = await import('../web/src/setup/SettingsForm.tsx');
const { Wizard } = await import('../web/src/setup/Wizard.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const GOAL = 'What matters most for this loop?';
const CHOICES: Choices = { presets: [{ value: 'a', label: 'Team A' }, { value: 'b', label: 'Team B' }] };
const ALL = SETUP.loop.fields.find((f) => f.key === 'goal')!.options!.map((o) => o.label);

async function screen(t: TestContext, view: 'page' | 'wizard', kind: SetupKind, start: Record<string, unknown>, mode: Mode = 'simple') {
  const sent: SettingsChange[] = [];
  let values = start;
  let redraw = () => {};
  const onChange = (change: SettingsChange) => { sent.push(change); };
  const Host = () => {
    const [, set] = useState(0);
    redraw = () => set((n) => n + 1);
    return view === 'wizard'
      ? createElement(Wizard, { kind, values, choices: CHOICES, onChange, onDone: () => {} })
      : createElement(SettingsForm, { kind, values, choices: CHOICES, onChange });
  };
  await act(async () => setMe(null));
  const m = await mount(t, () => createElement(Host), { me: null });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }));
  // The wizard asks for the team first; the goal is its second step.
  if (view === 'wizard' && kind === 'loop') {
    const form = find(m.box, (n) => n.nodeName === 'FORM');
    await act(async () => props(form).onSubmit({ preventDefault() {} }));
  }
  return Object.assign(m, { sent, store: async (next: Record<string, unknown>) => { values = next; await act(async () => redraw()); } });
}
type M = Awaited<ReturnType<typeof screen>>;

const group = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'FIELDSET' && (n.all() as Node_[]).some((c) => c.nodeName === 'LEGEND' && c.textContent === label))!;
const cards = (m: M, label = GOAL) => (group(m, label).all() as Node_[]).filter((n) => n.nodeName === 'LABEL');
const radioOf = (card: Node_) => find(card, (n) => n.nodeName === 'INPUT')!;
const titles = (m: M, label = GOAL) => cards(m, label).map((c) => ALL.find((t) => c.textContent.startsWith(t)) ?? c.textContent);
const card = (m: M, title: string) => cards(m).find((c) => c.textContent.startsWith(title))!;
const chosen = (m: M) => cards(m).filter((c) => props(radioOf(c)).checked).map((c) => ALL.find((t) => c.textContent.startsWith(t)));
const suggested = (m: M) => cards(m).filter((c) => c.textContent.includes('Suggested')).map((c) => ALL.find((t) => c.textContent.startsWith(t)));
const button = (m: M, label = GOAL) => byText(group(m, label), 'button', 'Show all');

for (const view of ['page', 'wizard'] as const) {
  for (const mode of ['simple', 'advanced'] as const) {
    test(`${view}, ${mode}: three goals are shown and only "Stay steady" is suggested`, async (t) => {
      const m = await screen(t, view, 'loop', { goal: 'steady' }, mode);
      assert.deepEqual(titles(m), ['Finish fast', 'Stay steady', 'Use each 5-hour limit']);
      assert.deepEqual(suggested(m), ['Stay steady']);
      assert.ok(card(m, 'Stay steady').textContent.includes('Selected'), 'the chosen card says both words');
      assert.equal(button(m)!.attributes['aria-label'], `Show all: ${GOAL}`);
    });
  }

  test(`${view}: a chosen goal further down is shown beside the suggested one`, async (t) => {
    const m = await screen(t, view, 'loop', { goal: 'full' });
    assert.deepEqual(titles(m), ['Finish fast', 'Stay steady', 'Full speed']);
    assert.deepEqual(chosen(m), ['Full speed']);
    assert.deepEqual(suggested(m), ['Stay steady']);
  });

  test(`${view}: "Show all" shows the six, goes away and moves the keyboard to the first new card`, async (t) => {
    const m = await screen(t, view, 'loop', { goal: 'steady' });
    await press(button(m));
    assert.deepEqual(titles(m), ALL);
    assert.ok(!button(m), 'the button is gone');
    assert.ok((globalThis.document.activeElement as unknown) === radioOf(card(m, 'Make the week last')), 'the keyboard is on the first new card');
    assert.equal(m.sent.length, 0);
  });

  test(`${view}: choosing one of the three keeps them in place and sends one change`, async (t) => {
    const m = await screen(t, view, 'loop', { goal: 'full' });
    const before = titles(m);
    await choose(radioOf(card(m, 'Finish fast')));
    assert.deepEqual(titles(m), before);
    assert.deepEqual(chosen(m), ['Finish fast']);
    assert.deepEqual(m.sent, [{ goal: 'fast' }]);
  });

  test(`${view}: a stored goal that changes to a hidden card shows it`, async (t) => {
    const m = await screen(t, view, 'loop', { goal: 'steady' });
    await m.store({ goal: 'half' });
    assert.deepEqual(titles(m), ['Finish fast', 'Stay steady', 'Leave room for me']);
    assert.deepEqual(chosen(m), ['Leave room for me']);
  });

  test(`${view}: a list of three and a list of two have no button`, async (t) => {
    const stage = 'How careful should the loop be?';
    const project = await screen(t, view, 'project', { repo_url: '/srv/thing', name: 'Thing' });
    if (view === 'wizard') {
      for (let i = 0; i < 3; i++) {
        const form = find(project.box, (n) => n.nodeName === 'FORM');
        await act(async () => props(form).onSubmit({ preventDefault() {} }));
      }
    }
    assert.equal(cards(project, stage).length, 3);
    assert.ok(!button(project, stage));

    const loop = await screen(t, view, 'loop', {});
    if (view === 'wizard') await press(byText(loop.box, 'button', 'Back'));
    assert.equal(cards(loop, 'Preset').length, 2);
    assert.ok(!button(loop, 'Preset'));
  });
}
