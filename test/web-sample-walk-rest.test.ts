// The walk over what the other two walks leave out: Add a project, Account, and the Idea, Feedback and View panels,
// against a real server with the sample data. Open tasks are changing these screens, so only headings, `check` and the requests
// are judged, not sentences, counts or the order of sections (UX: Jakob's Law, every page behaves like the others).
import test from 'node:test';
import assert from 'node:assert/strict';
import { choose, find, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { MODES, button, labelled, open, tag } from './helpers/sample-walk.ts';
import { setup } from './helpers/server.ts';
import { fillSampleData } from '../server/engine/sample.ts';

const PHONE = 390;
const SIZES = [{ size: 'wide', width: undefined }, { size: 'phone', width: PHONE }];
const PAGES = [{ path: '/setup', title: 'Add a project' }, { path: '/account', title: 'Account' },
  { path: '/account/password', title: 'Account' }, { path: '/account/copies', title: 'Account' }, { path: '/account/tokens', title: 'Account' }];

const headings = (box: Node_) => tag(box, 'H1').map((h) => h.textContent);
const changes = (asked: string[]) => asked.filter((a) => !a.startsWith('GET '));

test('Add a project, Account and the phone panels over the sample data are read without a failure and in plain words', async (t) => {
  const s = setup();
  t.after(s.close);
  await s.login();
  fillSampleData(s.db, Date.now());

  for (const mode of MODES) {
    for (const { size, width } of SIZES) {
      for (const { path, title } of PAGES) {
        await t.test(`${path}, ${mode}, ${size}`, async (t) => {
          const m = await open(t, s, path, mode, width);
          assert.deepEqual(headings(m.box), [title]);
          // Simple mode starts at the first step of the guided setup, with nothing filled in.
          if (path === '/setup' && mode === 'simple') {
            assert.ok(button(m.box, 'Next'), 'the guided steps are not drawn');
            assert.ok('disabled' in button(m.box, 'Back')!.attributes, 'not on the first step');
          }
          // Nothing about tokens is read before it is asked for.
          if (path === '/account/tokens') {
            await press(button(m.box, 'Show access tokens'));
            await m.settle();
          }
          m.check(`${path}, ${mode}, ${size}`);
          assert.deepEqual(changes(m.asked), [], `${path}: opening it changes nothing`);
        });
      }
    }

    const panels = [
      { panel: 'Idea', opener: (box: Node_) => button(box, 'Idea') },
      { panel: 'View', opener: (box: Node_) => find(box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(mode === 'simple' ? '· Simple' : '· Advanced')) },
    ];
    for (const { panel, opener } of panels) {
      await t.test(`the ${panel} panel on /now, ${mode}, phone`, async (t) => {
        const m = await open(t, s, '/now', mode, PHONE);
        const dialog = () => find(m.box, (n) => n.attributes.role === 'dialog');
        const heading = () => find(m.box, (n) => n.nodeName === 'H1');
        const below = heading();
        assert.ok(below, 'no page');
        assert.ok(!dialog(), 'a panel is open before anything is pressed');

        await press(opener(m.box));
        await m.settle();
        assert.ok(labelled(m.box, panel)?.attributes.role === 'dialog', `the ${panel} panel did not open`);
        m.check(`the ${panel} panel, ${mode}`);

        await press(button(dialog()!, 'Close'));
        await m.settle();
        assert.ok(!dialog(), `the ${panel} panel did not close`);
        assert.ok(heading() === below, 'the page below is gone');
        m.check(`/now after the ${panel} panel, ${mode}`);
        assert.deepEqual(changes(m.asked), [], `the ${panel} panel: opening and closing changes nothing`);
      });
    }
  }
});

const WIDE = 1200;

test('the Feedback panel and the wide screen\'s panels over the sample data are read without a failure and in plain words', async (t) => {
  const s = setup();
  t.after(s.close);
  await s.login();
  fillSampleData(s.db, Date.now());

  for (const mode of MODES) {
    const view = (box: Node_) => find(box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(mode === 'simple' ? '· Simple' : '· Advanced'));
    const feedback = { panel: 'Tell the team', opener: (box: Node_) => button(box, 'Feedback'), about: ['A task I pick', 'Something on the screen'] };
    const panels = [
      { ...feedback, width: PHONE },
      { ...feedback, width: WIDE },
      { panel: 'Idea', opener: (box: Node_) => button(box, '+ Idea'), about: [], width: WIDE },
      { panel: 'View', opener: view, about: [], width: WIDE },
    ];
    for (const { panel, opener, about, width } of panels) {
      await t.test(`the ${panel} panel on /now, ${mode}, ${width} wide`, async (t) => {
        const m = await open(t, s, '/now', mode, width, undefined, true);
        const dialog = () => find(m.box, (n) => n.attributes.role === 'dialog');
        const heading = () => find(m.box, (n) => n.nodeName === 'H1');
        const below = heading();
        assert.ok(below, 'no page');
        assert.ok(!dialog(), 'a panel is open before anything is pressed');

        await press(opener(m.box));
        await m.settle();
        assert.ok(labelled(m.box, panel)?.attributes.role === 'dialog', `the ${panel} panel did not open`);
        m.check(`the ${panel} panel, ${mode}`);
        for (const subject of about) {
          const radio = () => tag(tag(dialog()!, 'LABEL').find((l) => l.textContent.trim() === subject)!, 'INPUT')[0];
          await choose(radio());
          await m.settle();
          assert.equal(props(radio()).checked, true, `"${subject}" is not chosen`);
          m.check(`the ${panel} panel, ${subject}, ${mode}`);
        }

        await press(button(dialog()!, 'Close'));
        await m.settle();
        assert.ok(!dialog(), `the ${panel} panel did not close`);
        assert.ok(heading() === below, 'the page below is gone');
        m.check(`/now after the ${panel} panel, ${mode}`);
        assert.deepEqual(changes(m.asked), [], `the ${panel} panel: opening and closing changes nothing`);
      });
    }
  }
});
