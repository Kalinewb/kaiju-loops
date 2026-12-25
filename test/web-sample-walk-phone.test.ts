// The walk over the sample screens at a phone's width: the whole app, with the bar at the bottom and the folded board.
// Nothing here depends on the time of day, and the order of the parts of Now has its own test.
import { act } from 'react';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { find, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { MODES, NAMES, button, buttons, follow, labelled, open, section, tag } from './helpers/sample-walk.ts';
import type { Mode } from './helpers/sample-walk.ts';
import { setup } from './helpers/server.ts';
import { fillSampleData } from '../server/engine/sample.ts';
import type { OpenQuestion } from '../shared/questions.ts';

const WIDTH = 390;
const STAGES = ['Ready', 'Building', 'Tests', 'Review'];

/** Opens an address on a phone and makes sure it is the phone's page that was drawn. */
async function phone(t: TestContext, s: ReturnType<typeof setup>, path: string, mode: Mode) {
  const m = await open(t, s, path, mode, WIDTH);
  const bar = find(m.box, (n) => n.attributes['data-nav'] === 'bottom')!;
  assert.ok(bar, `${path}: no bottom bar`);
  assert.deepEqual(tag(bar, 'A').map((a) => a.textContent), ['Now', 'Plan', 'Insights', 'Loops']);
  assert.equal(find(m.box, (n) => n.attributes['data-nav'] === 'top'), undefined, `${path}: the wide bar is drawn`);
  const idea = button(m.box, 'Idea');
  assert.ok(idea?.attributes.class?.includes('rounded-round'), `${path}: no round Idea button`);
  assert.ok(find(m.box, (n) => n.nodeName === 'BUTTON' && n.textContent.includes(mode === 'simple' ? '· Simple' : '· Advanced')), `${path}: not in ${mode} mode`);
  return m;
}

const column = (box: Node_, stage: string) => find(box, (n) => n.nodeName === 'SECTION' && n.attributes['data-pick'] === `the ${stage} column`)!;
const rowOf = (box: Node_, stage: string) => tag(column(box, stage), 'BUTTON').find((b) => b.attributes['aria-expanded'] !== undefined)!;
const cardsOf = (box: Node_, stage: string) => tag(column(box, stage), 'BUTTON').filter((b) => b.attributes['aria-expanded'] === undefined);

test('every screen over the sample data is complete on a phone, read without a failure and in plain words', async (t) => {
  const s = setup();
  t.after(s.close);
  await s.login();
  fillSampleData(s.db, Date.now());

  for (const mode of MODES) {
    await t.test(`Now, ${mode}`, async (t) => {
      const m = await phone(t, s, '/now', mode);
      await press(button(m.box, 'Why?'));
      await m.settle();
      m.check('Now');
      assert.ok(m.view().includes('You are looking at sample data. It is made up.'));
      assert.ok(tag(section(m.box, 'Needs you'), 'ARTICLE').length > 0, 'nothing needs the owner');
      assert.ok(tag(section(m.box, 'Stopped by you'), 'LI').length > 0, 'no stopped task');
      assert.ok(find(m.box, (n) => n.attributes['data-state'] === 'failed')?.textContent.includes('Northwind Shop'), 'no red line');
      assert.equal(tag(labelled(m.box, 'Figures')!, 'LI').length, 4);
      assert.ok(tag(section(m.box, "Team's moves"), 'LI').length > 0, 'no moves');

      for (const stage of STAGES) {
        const row = rowOf(m.box, stage);
        assert.ok(row, `${stage} is not a row that opens`);
        assert.match(row.textContent, new RegExp(`^${stage} [1-9]\\d*$`));
        const open = row.attributes['aria-expanded'] === 'true';
        assert.equal(cardsOf(m.box, stage).length > 0, open, `${stage}: aria-expanded does not say whether it is open`);
        if (!open) await press(row);
        assert.equal(rowOf(m.box, stage).attributes['aria-expanded'], 'true', stage);
        assert.ok(cardsOf(m.box, stage).length > 0, `${stage} has no card`);
      }
      // Merged today holds a card or not by the time of day; its row is opened only when there is one.
      const merged = rowOf(m.box, 'Merged today');
      if (merged && merged.attributes['aria-expanded'] === 'false') await press(merged);
      await m.settle();
      m.check('Now with every row open');
    });

    for (const stage of STAGES) {
      await t.test(`the detail of a card in ${stage}, ${mode}`, async (t) => {
        const m = await phone(t, s, '/now', mode);
        if (rowOf(m.box, stage).attributes['aria-expanded'] === 'false') await press(rowOf(m.box, stage));
        await press(cardsOf(m.box, stage)[0]);
        await m.settle();
        m.check(`the detail in ${stage}`);
        const panel = find(m.box, (n) => n.attributes.role === 'dialog')!;
        assert.ok(panel, 'no detail');
        assert.equal(tag(labelled(panel, 'Steps')!, 'LI').length, 5);
        for (const part of ['Attempts', 'Assigned to', 'Give a hint']) assert.ok(panel.textContent.includes(part), `no "${part}"`);
        await press(button(panel, 'Close'));
        await m.settle();
        assert.ok(!find(m.box, (n) => n.attributes.role === 'dialog'), 'the detail did not close');
      });
    }

    await t.test(`Needs you, ${mode}`, async (t) => {
      const m = await phone(t, s, '/now', mode);
      const { questions } = (await s.call('GET', '/api/questions')).json as { questions: OpenQuestion[] };
      assert.ok(questions.length > 0, 'nothing needs the owner');
      const cards = () => tag(section(m.box, 'Needs you'), 'ARTICLE');
      assert.equal(cards().length, questions.length);
      for (const [i, q] of questions.entries()) {
        const more = button(cards()[i]!, 'Show all');
        if (more) await press(more);
        assert.ok(q.choices.length > 0, 'a question with no answer');
        for (const c of q.choices) assert.ok(button(cards()[i]!, c.label), `no button "${c.label}"`);
      }
      m.check('Needs you');
    });

    await t.test(`Plan, ${mode}`, async (t) => {
      const m = await phone(t, s, '/plan', mode);
      m.check('Plan');
      assert.ok(m.view().includes('are sample data. They are made up.'));
      assert.equal(buttons(m.box, 'Move up').length, 6, 'goals');
      assert.ok(buttons(m.box, 'Top').length > 0, 'an empty queue');
      assert.ok(buttons(m.box, 'Shape it').length > 0, 'no ideas');
    });

    await t.test(`Insights, ${mode}`, async (t) => {
      const m = await phone(t, s, '/insights', mode);
      m.check('Insights');
      assert.ok(m.view().includes('are sample data. They are made up.'));
      const tiles = tag(labelled(m.box, 'Key figures')!, 'ARTICLE');
      assert.equal(tiles.length, 4);
      for (const tile of tiles) assert.equal(tag(tile, 'LI').length, NAMES.length, tile.textContent);
      for (const name of NAMES) {
        for (const chart of ['where the time went', 'merged each day', 'why attempts fail', 'who spends the money']) {
          const list = labelled(m.box, `${name}: ${chart}`);
          assert.ok(list && tag(list, 'LI').length > 0, `${name}: ${chart} is empty`);
        }
      }
    });

    await t.test(`Loops, ${mode}`, async (t) => {
      const m = await phone(t, s, '/loops', mode);
      m.check('Loops');
      assert.ok(m.view().includes('are sample data. They are made up.'));
      const cards = tag(m.box, 'SECTION').filter((c) => c.attributes['aria-labelledby']?.startsWith('loop-'));
      assert.deepEqual(cards.map((c) => tag(c, 'H2')[0]!.textContent).sort(), [...NAMES].sort());
      const ledger = cards.find((c) => tag(c, 'H2')[0]!.textContent === 'Ledger API')!;
      assert.match(ledger.textContent, mode === 'simple' ? /Stopped: ready to start\./ : /stopped · setup complete/);
      assert.ok(button(ledger, 'Start'), 'Ledger API has no Start button');
    });

    for (const [path, name, part] of [['/loops/providers', 'AI providers', 'AI providers'], ['/loops/machines', 'Machines', 'Where the loops run.']] as const) {
      await t.test(`${name}, ${mode}`, async (t) => {
        const m = await phone(t, s, path, mode);
        m.check(name);
        assert.ok(m.view().includes('are sample data. They are made up.'));
        const list = tag(m.box, 'SECTION').find((c) => c.textContent.includes(part));
        assert.ok(list && tag(list, 'LI').length > 0, `"${part}" is empty`);
      });
    }

    for (const name of NAMES) {
      await t.test(`the loop of ${name}, ${mode}`, async (t) => {
        const m = await phone(t, s, `/loop/sample-${name.toLowerCase().replaceAll(' ', '-')}`, mode);
        m.check(name);
        assert.ok(m.view().includes('This project is sample data. It is made up.'));
        await follow(m, 'team');
        m.check(`${name}, team`);
        assert.ok(tag(section(m.box, 'Who gets what'), 'LI').length > 0, 'no rules');
        assert.match(section(m.box, 'Who is in this loop').textContent, /Product manager.*Engineer/s);
        await follow(m, 'checks');
        m.check(`${name}, checks`);
        assert.ok(tag(section(m.box, 'Sensitive areas'), 'LI').length > 0, 'no areas');
        // The live project is really worked on, so it has no made-up commands.
        if (mode === 'advanced' && name !== 'Pocket Notes') assert.match(m.view(), /npm run lint.*npm test/s);
        await follow(m, 'settings');
        m.check(`${name}, settings`);
        assert.match(m.view(), /Prototype crew/);
        if (mode === 'advanced') return;
        // The other steps of the Guided wizard are read too. Its Next button submits the step's form.
        let steps = 1;
        while (button(m.box, 'Next')) {
          assert.ok(++steps <= 10, 'the wizard does not come to its last step');
          const form = tag(m.box, 'FORM').find((f) => button(f, 'Next'))!;
          await act(async () => { props(form).onSubmit({ preventDefault() {} }); });
          await m.settle();
          m.check(`${name}, step ${steps}`);
        }
        assert.ok(steps > 1 && button(m.box, 'Finish'), 'the wizard was not walked to its end');
        assert.deepEqual(m.asked.filter((a) => !a.startsWith('GET ')), [], `${name}: walking the steps changes nothing`);
      });
    }
  }
});
