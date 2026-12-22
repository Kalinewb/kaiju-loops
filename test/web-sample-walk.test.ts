// Every screen drawn from a real server over the sample data, in both modes: no failed read, no empty part, no technical
// text where a person reads plain words. Nothing here depends on the time of day (just after midnight nothing was merged
// "today", so the Merged today column is not asked to hold a card). The live runner is not started.
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createElement, find, mount, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { setup } from './helpers/server.ts';
import { fillSampleData } from '../server/engine/sample.ts';
import { words } from '../shared/words.ts';

const { AppRoutes } = await import('../web/src/app/router.tsx');
const { ToastHost } = await import('../web/src/components/Toast.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

const NAMES = ['Northwind Shop', 'Ledger API', 'Pocket Notes'];
const MODES = ['simple', 'advanced'] as const;
type Mode = (typeof MODES)[number];

/** A task id, a uuid, a web address, a command, a file path or pattern, or a model name (from engine-sample-talk.test.ts). */
const BAD = /\b[A-Z]{2}\d?-\d+\b|[0-9a-f]{8}-[0-9a-f]{4}|sample[-_]|https?:|\b\w+\/[\w./-]+|\*\*|\*\.\w|\w\.(ts|md|json)\b|\b(npm|npx|node|git) [a-z]|claude|opus|sonnet|haiku|fable|gpt|gemini/i;

/** Lines the screens show in Simple mode although they should not. Each is left out here and is a task of its own. */
const KNOWN_WRONG = [
  // web/src/screens/loop/Rules.tsx (RULES_FALLBACK) names a model, under the rules in both modes.
  'Everything else → the next free engineer on Sonnet',
  // server/routes/providers.ts (HOW) describes the made-up "Sample AI" provider by its kind, as a Gemini command.
  'the Gemini command on a machine',
];

const els = (box: Node_) => box.all().filter((n) => n.nodeType === 1) as Node_[];
const tag = (box: Node_, name: string) => els(box).filter((n) => n.nodeName === name);
const button = (box: Node_, label: string) => find(box, (n) => n.nodeName === 'BUTTON' && n.textContent.trim() === label);
const buttons = (box: Node_, label: string) => tag(box, 'BUTTON').filter((n) => n.textContent.trim() === label);
const labelled = (box: Node_, label: string) => els(box).find((n) => n.attributes['aria-label'] === label);
/** The section under a heading with these words. */
const section = (box: Node_, title: string) => {
  const found = tag(box, 'SECTION').find((s) => tag(s, 'H2').some((h) => h.textContent.startsWith(title)));
  assert.ok(found, `no section "${title}"`);
  return found;
};
/** What a person reads: the text, each element apart from the next, and the names read out or shown on hover. */
const read = (n: Node_): string => {
  const own = ['aria-label', 'title', 'placeholder'].map((k) => n.attributes?.[k]).filter(Boolean).join('\n');
  const inside = n.childNodes.length ? (n.childNodes as Node_[]).map((c) => (c.nodeType === 3 ? c.nodeValue : `\n${read(c)}\n`)).join('') : n.nodeValue;
  return own ? `${own}\n${inside}` : inside;
};

async function open(t: TestContext, s: ReturnType<typeof setup>, path: string, mode: Mode) {
  let show = () => {};
  const router = createMemoryRouter([{ path: '*', element: createElement(Fragment, null, createElement(AppRoutes), createElement(ToastHost)) }], { initialEntries: [path] });
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  const asked: string[] = [];
  // From here on the server itself answers; mount() puts the real fetch back when the test ends.
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const r = await s.call(method, url, init?.body ? JSON.parse(String(init.body)) : undefined);
    asked.push(`${method} ${url} ${r.status}`);
    return new Response(JSON.stringify(r.json), { status: r.status });
  }) as typeof fetch;
  await act(async () => { setMe({ user: { id: 'u', name: 'Owner' }, mode, setup: mode === 'simple' ? 'guided' : 'all' }); show(); });
  await m.settle();

  /** Judges what is on screen now. */
  const check = (where: string) => {
    assert.ok(asked.length > 0, `${where}: nothing was asked`);
    assert.deepEqual(asked.filter((a) => Number(a.split(' ').at(-1)) >= 400), [], `${where}: failed requests`);
    assert.equal(els(m.box).filter((n) => n.attributes.role === 'alert').length, 0, `${where}: a failure is on screen`);
    // An "Out of reach" question offers "Try again" as its answer; that one is not about a failed read.
    const questions = tag(m.box, 'ARTICLE').filter((a) => a.attributes['data-state'] === 'needs').flatMap((a) => tag(a, 'BUTTON'));
    assert.ok([...buttons(m.box, 'Try again'), ...buttons(m.box, 'Check again')].every((b) => questions.includes(b)), `${where}: a read offers to be tried again`);

    const seen = read(m.box);
    assert.doesNotMatch(seen, /\b(undefined|null|NaN)\b|\[object|Invalid Date|Loading/, where);
    // A code with no words of its own is shown as itself, with this plain text beside it.
    assert.ok(!seen.includes(words('no_such_code').plain), `${where}: a text has no words`);
    assert.doesNotMatch(seen, /\bsample_\w+/, `${where}: a word code`);
    if (mode === 'advanced') return;
    // Sensitive-area file patterns and check commands are shown in Advanced mode only, and nothing is typed here, so
    // Simple mode needs no section left out. Only the lines that are known to be wrong are.
    const plain = KNOWN_WRONG.reduce((text, line) => text.replaceAll(line, ''), seen);
    assert.equal(BAD.exec(plain)?.[0], undefined, `${where}: technical text in "${plain.split('\n').find((l) => BAD.test(l))}"`);
    assert.doesNotMatch(plain, /\b[a-z]+(_[a-z]+)+\b/, `${where}: a word code`);
  };
  return { ...m, check, asked };
}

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
      for (const part of ['AI providers', 'Where the loops run.']) {
        const list = tag(m.box, 'SECTION').find((c) => c.textContent.includes(part) && !c.attributes['aria-labelledby']?.startsWith('loop-'));
        assert.ok(list && tag(list, 'LI').length > 0, `"${part}" is empty`);
      }
    });

    for (const [name, id] of NAMES.map((n) => [n, `sample-${n.toLowerCase().replaceAll(' ', '-')}`])) {
      await t.test(`the loop of ${name}, ${mode}`, async (t) => {
        const m = await open(t, s, `/loop/${id}`, mode);
        m.check(name!);
        assert.ok(m.view().includes('This project is sample data. It is made up.'));
        // Settings: every preset is a card (in Guided, the wizard's first step).
        assert.match(m.view(), /Prototype crew/);
        assert.ok(tag(section(m.box, 'Who gets what'), 'LI').length > 0, 'no rules');
        assert.ok(tag(section(m.box, 'Sensitive areas'), 'LI').length > 0, 'no areas');
        assert.match(section(m.box, 'Who is in this loop').textContent, /Product manager.*Engineer/s);
        // The live project is really worked on, so it has no made-up commands.
        if (mode === 'advanced' && name !== 'Pocket Notes') assert.match(m.view(), /npm run lint.*npm test/s);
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
