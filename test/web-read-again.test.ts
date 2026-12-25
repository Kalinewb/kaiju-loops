// The buttons that ask for a failed read once more: a press is answered at once by a line and a button that is off and
// keeps the keyboard; a read nobody pressed for shows nothing. The answers are held back, so "during the read" is seen.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { TestContext } from 'node:test';
import { MemoryRouter } from 'react-router-dom';
import { byText, createElement, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';

const { AccessTokens } = await import('../web/src/screens/account/AccessTokens.tsx');
const { MyPresets } = await import('../web/src/screens/loop/MyPresets.tsx');
const { ProjectLoops } = await import('../web/src/screens/loop/ProjectLoops.tsx');
const { SampleBar } = await import('../web/src/screens/now/SampleBar.tsx');
const { SampleNote } = await import('../web/src/components/SampleNote.tsx');
const { PlanScreen } = await import('../web/src/screens/plan/PlanScreen.tsx');
const { ReadAgain } = await import('../web/src/components/ReadAgain.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { markStale } = await import('../web/src/lib/resource.ts');

const LINE = 'Reading again…';
const why = (plain: string) => json(500, { error: plain, tech: `tech: ${plain}` });
const reason = { code: 'loop_stopped_owner', tech: 't', plain: 'Stopped by you.' };

interface Subject {
  name: string;
  draw: () => ReturnType<typeof createElement>;
  button: string;
  /** Pressed first, where the part is folded. */
  open?: string;
  /** Every read the button sends, with its good answer. */
  reads: Record<string, unknown>;
  good: string;
  /** What is shown after a failure, when it is fixed words and not the server's. */
  said?: string;
}
const SUBJECTS: Subject[] = [
  { name: 'a screen with LoadState', draw: () => createElement(AccessTokens), open: 'Show access tokens', button: 'Try again', reads: { '/api/tokens': [] }, good: 'No access tokens yet.' },
  { name: 'my presets', draw: () => createElement(MyPresets, { project: 'p1' }), button: 'Check again', reads: { '/api/presets': { presets: [] } }, good: 'None yet.' },
  { name: 'the sample bar', draw: () => createElement(SampleBar, { onAccepted() {} }), button: 'Check again', reads: { '/api/sample': { present: true } }, good: 'You are looking at sample data.', said: 'VibMngr could not check whether this is sample data.' },
  { name: 'the sample note', draw: () => createElement(SampleNote, {}), button: 'Check again', reads: { '/api/sample': { present: true, list: [{ id: 'p1', name: 'Notch' }] } }, good: 'Notch is sample data.', said: 'It is not known whether this is sample data, because the check failed.' },
  {
    name: "the project's loops", draw: () => createElement(ProjectLoops, { project: 'p1', ready: true }), button: 'Read the loops again',
    reads: { '/api/projects/p1/loops': { loops: [{ id: 'p1', project_id: 'p1', name: 'Build', job: 'build', wakes: 'always', wakes_arg: null, state: 'stopped', limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason }] } },
    good: 'Builds what is planned',
  },
  { name: 'Plan', draw: () => createElement(PlanScreen), button: 'Try again', reads: { '/api/plan': { goals: [], ideas: [], projects: [] }, '/api/queue': { tasks: [] } }, good: 'Nothing to plan yet.' },
];

const all = (m: Mounted) => m.box.all() as Node_[];
const lines = (m: Mounted) => all(m).filter((n) => n.attributes.role === 'status' && n.textContent === LINE);
const focused = (m: Mounted) => (m.box.ownerDocument as any).activeElement as Node_;

/** The subject with its first read failed, and the answers of the next ones held back until `answer` is called. */
async function failed(t: TestContext, s: Subject, mode: 'simple' | 'advanced') {
  let show = () => {};
  // Drawn only once the answers are in place, so the first read gets them.
  function Later() {
    const [on, set] = useState(false);
    show = () => set(true);
    return on ? createElement(MemoryRouter, { children: s.draw() }) : null;
  }
  const m = await mount(t, () => createElement(Later));
  const held: ((reply: Response) => void)[] = [];
  let hold = false;
  for (const url of Object.keys(s.reads)) {
    m.net.on(`GET ${url}`, () => (hold ? new Promise<Response>((done) => { held.push(done); }) : why('First failure.')) as Response);
  }
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(); });
  const tick = () => act(() => new Promise<void>((done) => setTimeout(done, 20)));
  if (s.open) await press(byText(m.box, 'button', s.open));
  await tick();
  hold = true;
  const button = () => byText(m.box, 'button', s.button);
  const reads = () => m.net.sent.filter((r) => r.method === 'GET' && r.path in s.reads).length;
  const answer = async (reply: (url: string) => Response, from = 0) => {
    const urls = m.net.sent.filter((r) => r.path in s.reads).slice(-held.length).map((r) => r.path);
    await act(async () => { held.splice(from).forEach((done, i) => done(reply(urls[i + from]!))); });
    await tick();
  };
  return { m, button, reads, answer, held, tick };
}

for (const s of SUBJECTS) {
  for (const mode of ['simple', 'advanced'] as const) {
    test(`${s.name}, ${mode}: a press says it is reading, and a second one sends nothing`, async (t) => {
      const p = await failed(t, s, mode);
      assert.ok(p.button(), 'the button is offered');
      assert.equal(lines(p.m).length, 0, 'no line at rest');
      assert.equal(p.button()!.attributes['aria-disabled'], undefined);

      const before = p.reads();
      const pressed = p.button()!;
      await press(pressed);
      assert.equal(p.reads(), before + Object.keys(s.reads).length);
      assert.equal(lines(p.m).length, 1);
      assert.ok(p.button() === pressed, 'the same button stays');
      assert.equal(pressed.attributes['aria-disabled'], 'true');
      assert.equal('disabled' in pressed.attributes, false);
      assert.equal(pressed.attributes['aria-describedby'], lines(p.m)[0]!.attributes.id);
      assert.ok(focused(p.m) === pressed, 'it keeps the keyboard');
      await act(async () => { props(pressed).onClick(); });
      assert.equal(p.reads(), before + Object.keys(s.reads).length, 'no second read');

      await p.answer(() => why('Second failure.'));
      assert.equal(lines(p.m).length, 0);
      assert.equal(p.button()!.attributes['aria-disabled'], undefined);
      const shown = s.said ?? (mode === 'simple' ? 'Second failure.' : 'tech: Second failure.');
      assert.ok(p.m.view().includes(shown), shown);

      await press(p.button());
      assert.equal(lines(p.m).length, 1, 'it works again');
      await p.answer((url) => json(200, s.reads[url]));
      assert.ok(p.m.view().includes(s.good), s.good);
      assert.equal(p.button(), undefined);
      assert.equal(lines(p.m).length, 0);
    });
  }

  test(`${s.name}: a read in the background shows no line`, async (t) => {
    const p = await failed(t, s, 'simple');
    const before = p.reads();
    await act(async () => markStale());
    assert.ok(p.reads() > before, 'it is reading');
    assert.equal(lines(p.m).length, 0);
    assert.equal(p.button()!.attributes['aria-disabled'], undefined);
    await p.answer(() => why('Again.'));
  });
}

test('Plan says it is reading until both reads have ended', async (t) => {
  const plan = SUBJECTS.find((s) => s.name === 'Plan')!;
  const p = await failed(t, plan, 'simple');
  await press(p.button());
  // Only the first of the two answers, which is the goals and ideas.
  await act(async () => { p.held.shift()!(json(200, plan.reads['/api/plan'])); });
  await p.tick();
  assert.equal(lines(p.m).length, 1, 'the queue is still being read');
  assert.equal(p.button()!.attributes['aria-disabled'], 'true');
  await act(async () => { p.held.shift()!(why('The queue failed.')); });
  await p.tick();
  assert.equal(lines(p.m).length, 0);
  assert.ok(p.m.view().includes('The queue failed.'));
});

test('an action that returns no promise shows no line', async (t) => {
  let pressed = 0;
  const m = await mount(t, () => createElement(ReadAgain, { onRead: () => { pressed++; }, children: 'Try again' }));
  await press(byText(m.box, 'button', 'Try again'));
  await press(byText(m.box, 'button', 'Try again'));
  assert.equal(pressed, 2);
  assert.equal(lines(m).length, 0);
});
