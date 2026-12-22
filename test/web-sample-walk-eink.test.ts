// The walk over the sample screens in E-ink, where a long list has pages (Miller's Law) and nothing refreshes by itself:
// every page of every paged list is judged, not only the first. Nothing here depends on the time of day.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { eventSources, find, press, props } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { MODES, button, buttons, open, tag } from './helpers/sample-walk.ts';
import type { Mode } from './helpers/sample-walk.ts';
import { setup } from './helpers/server.ts';
import { fillSampleData } from '../server/engine/sample.ts';

const { closeStream } = await import('../web/src/lib/stream.ts');
const { resetAppearance } = await import('../web/src/lib/appearance.ts');

test.afterEach(() => { closeStream(); resetAppearance(); });

const WIDTHS = [1200, 390];
/** More pages than any list over the sample data has, so a button that never goes off fails instead of hanging. */
const MOST_PAGES = 30;

type Walked = Awaited<ReturnType<typeof open>>;

const isPages = (n: Node_) => n.nodeName === 'NAV' && !!n.attributes['aria-label']?.endsWith(', pages');
/** The list a page bar turns: its neighbour with the same name. */
const listOf = (nav: Node_) => {
  const label = nav.attributes['aria-label']!.slice(0, -', pages'.length);
  const list = (nav.parentNode!.childNodes as Node_[]).find((n) => n.nodeName === 'UL' && n.attributes['aria-label'] === label);
  assert.ok(list, `no list for "${nav.attributes['aria-label']}"`);
  return list;
};
/** The page bars in a part of the screen, leaving out those of a list inside another paged list. */
const outermost = (scope: Node_) => {
  const navs = (scope.all() as Node_[]).filter((n) => n !== scope && isPages(n));
  const lists = navs.map(listOf);
  return navs.filter((nav) => !lists.some((list) => list !== scope && list.contains(nav)));
};

const off = (nav: Node_, label: string) => {
  const b = button(nav, label);
  assert.ok(b, `${nav.attributes['aria-label']}: no "${label}"`);
  return !!props(b).disabled;
};

/** Presses one of the two page buttons until it is off, calling `each` on every page it comes to. */
async function turn(m: Walked, nav: Node_, label: string, each: () => Promise<void>) {
  for (let pressed = 0; !off(nav, label); pressed++) {
    assert.ok(pressed < MOST_PAGES, `${nav.attributes['aria-label']}: "${label}" never goes off`);
    await press(button(nav, label));
    await m.settle();
    await each();
  }
}

/** Judges every page of every paged list in a part of the screen, and the way back. Gives the names of those lists. */
async function walk(m: Walked, scope: Node_, where: string): Promise<string[]> {
  const seen: string[] = [];
  for (const nav of outermost(scope)) {
    const name = nav.attributes['aria-label']!;
    const list = listOf(nav);
    const first = () => tag(list, 'LI')[0]?.textContent;
    const start = first();
    assert.ok(start, `${where}: ${name}: the first page is empty`);
    assert.ok(off(nav, 'Previous page') && !off(nav, 'Next page'), `${where}: ${name}: does not start on the first of several pages`);
    seen.push(name);
    // A list inside this one is judged on each page it is on.
    const inside = async () => { seen.push(...await walk(m, list, where)); };
    await inside();
    await turn(m, nav, 'Next page', async () => {
      m.check(`${where}: ${name}: ${nav.textContent}`);
      assert.ok(tag(list, 'LI').length > 0, `${where}: ${name}: an empty page`);
      await inside();
    });
    await turn(m, nav, 'Previous page', async () => {});
    assert.equal(first(), start, `${where}: ${name}: the way back does not end at the first page`);
  }
  return seen;
}

/** The checks every screen gets: its first page, one "Update now", no live stream, then every further page. */
async function screen(m: Walked, where: string) {
  m.check(where);
  assert.equal(buttons(m.box, 'Update now').length, 1, `${where}: "Update now"`);
  const lists = await walk(m, m.box, where);
  assert.equal(eventSources.length, 0, `${where}: a live stream was opened`);
  return lists;
}

const column = (box: Node_, stage: string) => find(box, (n) => n.nodeName === 'SECTION' && n.attributes['data-pick'] === `the ${stage} column`)!;
/** On a phone a column is a row that has to be opened; on a wide screen there is no such row. */
const row = (box: Node_, stage: string) => tag(column(box, stage), 'BUTTON').find((b) => b.attributes['aria-expanded'] !== undefined && !b.closest('nav'));

async function now(t: TestContext, s: ReturnType<typeof setup>, mode: Mode, width: number) {
  const m = await open(t, s, '/now', mode, width, 'eink');
  if (width < 760) {
    for (const stage of ['Ready', 'Building', 'Tests', 'Review', 'Merged today']) {
      // Merged today may hold nothing just after midnight, and then has no row to open.
      const r = row(m.box, stage);
      if (r?.attributes['aria-expanded'] === 'false') await press(r);
    }
    await m.settle();
  }
  return m;
}

test('every page of the sample screens in E-ink is complete, read without a failure and in plain words', async (t) => {
  const s = setup();
  t.after(s.close);
  await s.login();
  fillSampleData(s.db, Date.now());

  for (const width of WIDTHS) {
    for (const mode of MODES) {
      const at = `${mode}, ${width} wide`;

      await t.test(`Now, ${at}`, async (t) => {
        const m = await now(t, s, mode, width);
        await press(button(m.box, 'Why?'));
        await m.settle();
        await screen(m, 'Now');
      });

      await t.test(`the detail of a card, ${at}`, async (t) => {
        const m = await now(t, s, mode, width);
        const card = tag(column(m.box, 'Building'), 'BUTTON').find((b) => b.attributes['aria-expanded'] === undefined && !b.closest('nav'));
        await press(card);
        await m.settle();
        m.check('the detail');
        const panel = find(m.box, (n) => n.attributes.role === 'dialog')!;
        assert.ok(panel, 'no detail');
        await walk(m, panel, 'the detail');
        assert.equal(eventSources.length, 0, 'the detail: a live stream was opened');
      });

      await t.test(`Plan, ${at}`, async (t) => {
        const m = await open(t, s, '/plan', mode, width, 'eink');
        const lists = await screen(m, 'Plan');
        assert.ok(lists.length > 0, 'no list on Plan has a second page');
      });

      for (const [name, path] of [['Insights', '/insights'], ['Loops', '/loops']] as const) {
        await t.test(`${name}, ${at}`, async (t) => {
          await screen(await open(t, s, path, mode, width, 'eink'), name);
        });
      }
    }
  }
});
