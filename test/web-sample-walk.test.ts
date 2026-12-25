// Every screen drawn from a real server over the sample data, in both modes: no failed read, no empty part, no technical
// text where a person reads plain words. Nothing here depends on the time of day (just after midnight nothing was merged
// "today", so the Merged today column is not asked to hold a card). The live runner is not started.
import { act } from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { find, press, props } from './helpers/web-harness.ts';
import { MODES, NAMES, button, buttons, follow, labelled, open, section, tag } from './helpers/sample-walk.ts';
import { setup } from './helpers/server.ts';
import { fillSampleData } from '../server/engine/sample.ts';

test('every screen over the sample data is complete, read without a failure and in plain words', async (t) => {
  const s = setup();
  t.after(s.close);
  await s.login();
  fillSampleData(s.db, Date.now());

  for (const mode of MODES) {
    await t.test(`Now, ${mode}`, async (t) => {
      const m = await open(t, s, '/now', mode);
      // The "Why?" of the red line is read too.
      await press(button(m.box, 'Why?'));
      await m.settle();
      m.check('Now');
      assert.ok(m.view().includes('You are looking at sample data. It is made up.'));
      for (const stage of ['Ready', 'Building', 'Tests', 'Review']) {
        const column = find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['data-pick'] === `the ${stage} column`)!;
        assert.ok(tag(column, 'BUTTON').length > 0, `${stage} has no card`);
      }
      assert.ok(find(m.box, (n) => n.attributes['data-pick'] === 'the Merged today column'));
      assert.ok(tag(section(m.box, 'Needs you'), 'ARTICLE').length > 0, 'nothing needs the owner');
      assert.ok(tag(section(m.box, 'Stopped by you'), 'LI').length > 0, 'no stopped task');
      assert.ok(find(m.box, (n) => n.attributes['data-state'] === 'failed')?.textContent.includes('Northwind Shop'), 'no red line');
      assert.equal(tag(labelled(m.box, 'Figures')!, 'LI').length, 4);
      assert.ok(tag(section(m.box, "Team's moves"), 'LI').length > 0, 'no moves');
    });

    for (const stage of ['Ready', 'Building', 'Tests', 'Review']) {
      await t.test(`the detail of a card in ${stage}, ${mode}`, async (t) => {
        const m = await open(t, s, '/now', mode);
        const column = find(m.box, (n) => n.nodeName === 'SECTION' && n.attributes['data-pick'] === `the ${stage} column`)!;
        await press(tag(column, 'BUTTON')[0]);
        await m.settle();
        m.check(`the detail in ${stage}`);
        const panel = find(m.box, (n) => n.attributes.role === 'dialog')!;
        assert.ok(panel, 'no detail');
        assert.equal(tag(labelled(panel, 'Steps')!, 'LI').length, 5);
        for (const part of ['Attempts', 'Assigned to', 'Give a hint']) assert.ok(panel.textContent.includes(part), `no "${part}"`);
      });
    }

    await t.test(`Plan, ${mode}`, async (t) => {
      const m = await open(t, s, '/plan', mode);
      m.check('Plan');
      assert.ok(m.view().includes('are sample data. They are made up.'));
      assert.equal(buttons(m.box, 'Move up').length, 6, 'goals');
      assert.ok(buttons(m.box, 'Top').length > 0, 'an empty queue');
      assert.ok(buttons(m.box, 'Shape it').length > 0, 'no ideas');
    });

    await t.test(`Insights, ${mode}`, async (t) => {
      const m = await open(t, s, '/insights', mode);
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
      const m = await open(t, s, '/loops', mode);
      m.check('Loops');
      assert.ok(m.view().includes('are sample data. They are made up.'));
      const cards = tag(m.box, 'SECTION').filter((c) => c.attributes['aria-labelledby']?.startsWith('loop-'));
      assert.equal(cards.length, 3);
      const ledger = cards.find((c) => tag(c, 'H2')[0]!.textContent === 'Ledger API')!;
      assert.match(ledger.textContent, mode === 'simple' ? /Stopped: ready to start\./ : /stopped · setup complete/);
      assert.ok(button(ledger, 'Start'), 'Ledger API has no Start button');
    });

    for (const [path, name, part] of [['/loops/providers', 'AI providers', 'AI providers'], ['/loops/machines', 'Machines', 'Where the loops run.']] as const) {
      await t.test(`${name}, ${mode}`, async (t) => {
        const m = await open(t, s, path, mode);
        m.check(name);
        assert.ok(m.view().includes('are sample data. They are made up.'));
        const list = tag(m.box, 'SECTION').find((c) => c.textContent.includes(part));
        assert.ok(list && tag(list, 'LI').length > 0, `"${part}" is empty`);
      });
    }

    for (const [name, id] of NAMES.map((n) => [n, `sample-${n.toLowerCase().replaceAll(' ', '-')}`])) {
      await t.test(`the loop of ${name}, ${mode}`, async (t) => {
        const m = await open(t, s, `/loop/${id}`, mode);
        m.check(name!);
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
        // Settings: every preset is a card (in Guided, the wizard's first step).
        assert.match(m.view(), /Prototype crew/);
        // The other steps of the Guided wizard are read too. Its Next button submits the step's form.
        if (mode === 'advanced') return;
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
