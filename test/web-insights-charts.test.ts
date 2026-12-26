// The Insights charts, drawn from what the real read functions of server/insights.ts return for a small seeded database.
// Typing `data` as InsightsData is the check that shared/insights.ts matches those functions.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { readFileSync } from 'node:fs';
import {
  attemptsMergedShare, costPerMergedTask, failureReasons, mergedPerDay, mergedPerProject, spendByTemplate,
  spendOnUnmergedWork, timeByPhase,
} from '../server/insights.ts';
import type { InsightsRange } from '../server/insights.ts';
import type { InsightsData } from '../shared/insights.ts';
import type { Mode } from '../shared/api.ts';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { contrast } from './helpers/colour-contrast.ts';
import { setup } from './helpers/server.ts';

const { Charts } = await import('../web/src/screens/insights/Charts.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { setAppearance } = await import('../web/src/lib/appearance.ts');

const HOUR = 3_600_000;
const SINCE = Date.parse('2026-12-15T00:00:00Z');
const UNTIL = Date.parse('2026-12-20T23:00:00Z');
const RANGE: InsightsRange = { since: SINCE, until: UNTIL };
const DAY = 86_400_000;

/** A database with two projects, Notch and Kaiju Planner, and short ways to write their records. */
function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const db = s.db;
  let id = 0;
  const run = (sql: string, ...args: (string | number | null)[]) => db.prepare(sql).run(...args);
  for (const [p, key, name, at] of [['n', 'N', 'Notch', 1], ['k', 'C', 'Kaiju Planner', 2]] as const) {
    run('INSERT INTO projects (id, key, name, created_at) VALUES (?,?,?,?)', p, key, name, at);
  }
  const task = (project: string, mergedAt: number | null = null) => {
    const taskId = `t${++id}`;
    run("INSERT INTO tasks (id, project_id, seq, title, stage, stage_since, checks, merged_at, created_at, updated_at) VALUES (?,?,?,?,?,0,?,?,0,0)",
      taskId, project, id, taskId, mergedAt === null ? 'ready' : 'merged', '[{"cmd":"true","expect":"exit0"}]', mergedAt);
    return taskId;
  };
  const attempt = (taskId: string, outcome: string, o: { counted?: boolean } = {}) => {
    const attemptId = `a${++id}`;
    run('INSERT INTO attempts (id, task_id, n, started_at, ended_at, outcome, counted, fail_code) VALUES (?,?,?,?,?,?,?,?)',
      attemptId, taskId, id, SINCE, SINCE + HOUR, outcome, o.counted === false ? 0 : 1, outcome === 'merged' ? null : outcome);
    return attemptId;
  };
  const person = (project: string, template: string) => {
    const personId = `${project}-${template}`;
    run('INSERT OR IGNORE INTO people (id, project_id, template, name) VALUES (?,?,?,?)', personId, project, template, template);
    return personId;
  };
  const spend = (project: string, usd: number, o: { attemptId?: string; personId?: string } = {}) =>
    run("INSERT INTO model_runs (id, project_id, attempt_id, person_id, role, started_at, cost_usd) VALUES (?,?,?,?,'build',?,?)",
      `r${++id}`, project, o.attemptId ?? null, o.personId ?? null, SINCE + HOUR, usd);
  const phase = (project: string, name: string, hours: number, from = SINCE) =>
    run('INSERT INTO phases (id, project_id, phase, cause_code, cause_plain, started_at, ended_at) VALUES (?,?,?,?,?,?,?)', `ph${++id}`, project, name, name, 'Waiting.', from, from + hours * HOUR);
  return { db, task, attempt, person, spend, phase };
}
type World = ReturnType<typeof world>;

/** Every figure the charts draw, from the real read functions. */
function read(w: World, o: { asleep?: boolean } = {}): InsightsData {
  return {
    merged: mergedPerProject(w.db, RANGE),
    share: attemptsMergedShare(w.db, RANGE),
    cost: costPerMergedTask(w.db, RANGE),
    unmerged: spendOnUnmergedWork(w.db, RANGE),
    time: timeByPhase(w.db, RANGE, { asleep: o.asleep ?? false }),
    perDay: mergedPerDay(w.db, RANGE),
    failures: failureReasons(w.db, RANGE),
    spend: spendByTemplate(w.db, RANGE),
  };
}

/** Notch: 3 merged (2 on 15 Dec, 1 on 19 Dec) of 12 attempts, 11 failures, $20 spent. Kaiju Planner: 2 merged, 2 of 4, $8. */
function seed(w: World, which: { kaiju?: boolean } = { kaiju: true }) {
  const merged = [SINCE + HOUR, SINCE + 2 * HOUR, SINCE + 4 * DAY + HOUR].map((at) => w.attempt(w.task('n', at), 'merged'));
  const open = w.task('n');
  const failed = [
    ...Array.from({ length: 4 }, () => w.attempt(open, 'checks_failed')),
    ...Array.from({ length: 3 }, () => w.attempt(open, 'review_blocked')),
    ...Array.from({ length: 2 }, () => w.attempt(open, 'guard_blocked')),
    ...Array.from({ length: 2 }, () => w.attempt(open, 'requeued_red', { counted: false })),
  ];
  const engineer = w.person('n', 'engineer'), lead = w.person('n', 'lead');
  w.spend('n', 10, { attemptId: merged[0], personId: engineer });
  w.spend('n', 4, { attemptId: failed[0], personId: engineer });
  w.spend('n', 3, { attemptId: failed[4], personId: lead });
  w.spend('n', 3);
  for (const [phase, hours] of [['waiting_start', 5], ['building', 1], ['waiting_tests', 2], ['tests', 2]] as const) w.phase('n', phase, hours);
  if (!which.kaiju) return;
  const k = [SINCE + DAY + HOUR, SINCE + 5 * DAY + HOUR].map((at) => w.attempt(w.task('k', at), 'merged'));
  const kOpen = w.task('k');
  const kFailed = [w.attempt(kOpen, 'checks_failed'), w.attempt(kOpen, 'checks_failed')];
  w.spend('k', 6, { attemptId: k[0], personId: w.person('k', 'engineer') });
  w.spend('k', 2, { attemptId: kFailed[0], personId: w.person('k', 'reviewer') });
  for (const [phase, hours] of [['building', 6], ['review', 2], ['waiting_start', 2]] as const) w.phase('k', phase, hours);
}

const JOBS = { engineer: 'Engineers', lead: 'Lead' };

async function draw(t: TestContext, data: InsightsData, o: { mode?: Mode; jobNames?: Record<string, string>; appearance?: 'light' | 'eink' } = {}) {
  const m = await mount(t, () => createElement(Charts, { data, jobNames: o.jobNames ?? JOBS }), { me: null });
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: o.mode ?? 'simple', setup: 'guided' }));
  if (o.appearance) await act(async () => setAppearance(o.appearance!));
  t.after(() => { setAppearance('light'); });
  return m;
}

const nodes = (box: Node_) => box.all() as Node_[];
const find = (box: Node_, tag: string, ok: (n: Node_) => boolean) => nodes(box).filter((n) => n.nodeName === tag.toUpperCase() && ok(n));
const chart = (box: Node_, title: string): Node_ => {
  const [section] = find(box, 'section', (n) => find(n, 'h2', (h) => h.textContent === title).length > 0);
  assert.ok(section, `a chart titled "${title}"`);
  return section;
};
const labelled = (box: Node_, label: string): Node_ => {
  const [list] = find(box, 'ul', (n) => n.attributes['aria-label'] === label);
  assert.ok(list, `a list labelled "${label}"`);
  return list;
};
const items = (list: Node_) => find(list, 'li', (n) => n.parentNode === list).map((n) => n.textContent);
const tile = (box: Node_, title: string): string[] => {
  const [article] = find(box, 'article', (n) => find(n, 'h3', (h) => h.textContent === title).length > 0);
  assert.ok(article, `a tile titled "${title}"`);
  const [list] = find(article, 'ul', () => true);
  return list ? items(list) : [];
};

const QUESTIONS = ["Where does an attempt's time go?", 'How many merged each day?', 'Why do attempts fail?', 'Who spends the money?'];

test('every chart is titled with the question it answers, and the dollar note ends the page', async (t) => {
  const w = world(t); seed(w);
  const m = await draw(t, read(w));
  const titles = find(m.box, 'h2', () => true).map((h) => h.textContent);
  assert.deepEqual(titles, QUESTIONS);
  for (const title of ['Merged', 'Attempts that ended in a merge', 'Cost per merged task', 'Spent on work that did not merge']) tile(m.box, title);
  const notes = find(m.box, 'p', (p) => p.textContent === 'Dollar figures are estimates at API prices, not a bill.');
  assert.equal(notes.length, 1);
  const last = find(m.box, 'p', () => true).at(-1)!;
  assert.ok(last === notes[0], 'the note is the last line');
});

test('the four tiles give each of two projects its figure and what it rests on', async (t) => {
  const w = world(t); seed(w);
  const m = await draw(t, read(w));
  const merged = find(m.box, 'article', (n) => find(n, 'h3', (h) => h.textContent === 'Merged').length > 0)[0];
  assert.match(merged.textContent, /^Merged5/, 'the total comes first');
  assert.match(merged.textContent, /Rests on 5 merged tasks\./);
  assert.deepEqual(tile(m.box, 'Merged'), ['Notch 3tasks merged', 'Kaiju Planner 2tasks merged']);
  assert.deepEqual(tile(m.box, 'Attempts that ended in a merge'), ['Notch 25%3 of 12 finished attempts', 'Kaiju Planner 50%2 of 4 finished attempts']);
  assert.deepEqual(tile(m.box, 'Cost per merged task'), [
    'Notch $6.67$20 spent in all, 3 tasks merged, from 4 priced pieces of work',
    'Kaiju Planner $4.00$8 spent in all, 2 tasks merged, from 2 priced pieces of work',
  ]);
  assert.deepEqual(tile(m.box, 'Spent on work that did not merge'), [
    'Notch $7 of $17spent on attempts, from 3 priced pieces of work',
    'Kaiju Planner $2 of $8spent on attempts, from 2 priced pieces of work',
  ]);
});

test("Where does an attempt's time go? is one stacked bar per project, and its legend repeats each word and figure", async (t) => {
  const w = world(t); seed(w);
  const m = await draw(t, read(w));
  const section = chart(m.box, "Where does an attempt's time go?");
  assert.doesNotMatch(section.textContent, /Time a machine was asleep is left out\./);
  const bars = find(section, 'div', (n) => n.attributes.role === 'img');
  assert.deepEqual(bars.map((b) => b.attributes['aria-label']), [
    'Notch: Waiting to start 50%, Building 10%, Checks and tests 40%',
    'Kaiju Planner: Waiting to start 20%, Building 60%, Review 20%',
  ]);
  assert.deepEqual(items(labelled(section, 'Notch: where the time went')), ['Waiting to start50%5 h', 'Building10%1 h', 'Checks and tests40%4 h']);
  assert.deepEqual(items(labelled(section, 'Kaiju Planner: where the time went')), ['Waiting to start20%2 h', 'Building60%6 h', 'Review20%2 h']);
  assert.match(section.textContent, /Rests on 4 recorded stretches of time, 10 h in all\./);
  assert.match(section.textContent, /10% of the time is model work\./);
  assert.match(section.textContent, /80% of the time is model work\./);
  // Each segment is as long as its time.
  assert.deepEqual(find(bars[0], 'div', (n) => 'data-group' in n.attributes).map((n) => n.style as unknown as { flex: string }).map((s) => s.flex), ['18000000 1 0%', '3600000 1 0%', '14400000 1 0%']);
});

test('the time chart names the group of the hours a machine slept', async (t) => {
  const w = world(t); seed(w, { kaiju: false });
  w.phase('n', 'asleep', 2);
  const m = await draw(t, read(w, { asleep: true }));
  const section = chart(m.box, "Where does an attempt's time go?");
  assert.doesNotMatch(section.textContent, /The time includes hours a machine was asleep\./);
  assert.ok(items(labelled(section, 'Notch: where the time went')).includes('Machine asleep17%2 h'));
});

test('How many merged each day? shows every day with the number on its bar, days with no merge too', async (t) => {
  const w = world(t); seed(w);
  const m = await draw(t, read(w));
  const section = chart(m.box, 'How many merged each day?');
  const notch = find(labelled(section, 'Notch: merged each day'), 'li', () => true);
  assert.deepEqual(notch.map((d) => d.attributes['aria-label']), [
    '15 Dec: 2 merged', '16 Dec: 0 merged', '17 Dec: 0 merged', '18 Dec: 0 merged', '19 Dec: 1 merged', '20 Dec: 0 merged',
  ]);
  assert.deepEqual(notch.map((d) => d.textContent), ['215 Dec', '016 Dec', '017 Dec', '018 Dec', '119 Dec', '020 Dec']);
  const heights = notch.map((d) => parseInt(String((find(d, 'span', (s) => s.attributes['aria-hidden'] === 'true')[0].style as unknown as { height: string }).height), 10));
  assert.deepEqual(heights, [80, 0, 0, 0, 40, 0], 'a day with none has no bar, and the tallest is 80 px');
  const kaiju = find(labelled(section, 'Kaiju Planner: merged each day'), 'li', () => true);
  assert.deepEqual(kaiju.map((d) => d.textContent.slice(0, 1)), ['0', '1', '0', '0', '0', '1']);
  assert.match(section.textContent, /Rests on 3 merged tasks over 6 days\./);
});

test('Why do attempts fail? and Who spends the money? are bar lists with each figure written out', async (t) => {
  const w = world(t); seed(w);
  const m = await draw(t, read(w));
  const fail = chart(m.box, 'Why do attempts fail?');
  assert.deepEqual(items(labelled(fail, 'Notch: why attempts fail')), ['Tests4 · 36%', 'Review3 · 27%', 'Change rules2 · 18%', 'Waited because the main line was red2 · 18%']);
  assert.deepEqual(items(labelled(fail, 'Kaiju Planner: why attempts fail')), ['Tests2 · 100%']);
  assert.match(fail.textContent, /Rests on 11 failed attempts\./);
  const money = chart(m.box, 'Who spends the money?');
  assert.deepEqual(items(labelled(money, 'Notch: who spends the money')), ['Engineers70% · $14', 'Lead15% · $3', 'Work with no person on record15% · $3']);
  assert.deepEqual(items(labelled(money, 'Kaiju Planner: who spends the money')), ['Engineers75% · $6', 'Another job25% · $2']);
  assert.match(money.textContent, /\$20 in all, from 4 priced pieces of work\./);
  // A bar is as long as its share, and the list's own figures say the same.
  const widths = find(labelled(money, 'Notch: who spends the money'), 'div', (n) => n.attributes['aria-hidden'] === 'true').map((n) => (n.childNodes[0] as Node_).style as unknown as { width: string });
  assert.deepEqual(widths.map((x) => x.width), ['70%', '15%', '15%']);
});

test('Simple shows no ids or technical wording; Advanced shows them', async (t) => {
  const w = world(t); seed(w);
  const data = read(w);
  const m = await draw(t, data, { mode: 'simple' });
  const technical = ['checks_failed', 'review_blocked', 'requeued_red', 'model_runs', 'merged_at', 'waiting_', 'includesAsleep', 'basis:'];
  for (const word of technical) assert.equal(m.view().includes(word), false, word);
  assert.equal(/\bengineer\b/.test(m.view()), false, 'no template id');
  assert.equal(nodes(m.box).some((n) => 'data-project' in n.attributes), false, 'no project id');
  await act(async () => setMe({ user: { id: 'u', name: 'O' }, mode: 'advanced', setup: 'guided' }));
  for (const word of ['checks_failed', 'review_blocked', 'requeued_red', 'model_runs', 'merged_at', 'basis:', 'no person', 'engineer', 'waiting_tests 2 h · tests 2 h']) assert.ok(m.view().includes(word), word);
  assert.equal(m.view().includes('includesAsleep'), false, 'the time chart no longer repeats the heading line');
  assert.deepEqual(nodes(m.box).filter((n) => 'data-project' in n.attributes).map((n) => n.attributes['data-project']), ['n', 'k', 'n', 'k', 'n', 'k', 'n', 'k'], 'each project in each of the four charts');
  // The plain words stay in Advanced too, next to the technical ones.
  assert.match(m.view(), /Tests · checks_failed/);
});

test('with nothing to rest on, each figure says so in the note\'s words and never shows a zero share or average', async (t) => {
  const w = world(t);
  const data = read(w);
  const m = await draw(t, data);
  const view = m.view();
  for (const p of [data.share.projects[0], data.cost.projects[0], data.unmerged.projects[0], data.time.projects[0], data.perDay.projects[0], data.failures.projects[0], data.spend.projects[0]]) {
    assert.ok(p.note, 'the read function gave a note');
    assert.ok(view.includes(p.note.plain), p.note.plain);
  }
  assert.ok(view.includes('Nothing has been merged in this time.'));
  assert.ok(view.includes('No attempt has finished in this time.'));
  assert.equal(/(^|[^\d.])0%/.test(view), false, 'no zero share');
  assert.equal(/\$0|NaN|undefined|null/.test(view), false, 'no zero average, no broken figure');
  assert.equal(find(m.box, 'div', (n) => n.attributes.role === 'img').length, 0, 'nothing is drawn');
  assert.equal(find(m.box, 'li', (n) => 'data-day' in n.attributes).length, 0, 'no empty bars');
  assert.equal(find(m.box, 'p', (p) => /^Rests on/.test(p.textContent)).length, 0, 'nothing says it rests on 0');
});

test('with no project at all, each chart says there is nothing to show', async (t) => {
  const w = world(t); w.db.exec('DELETE FROM projects');
  const m = await draw(t, read(w));
  assert.equal(m.view().split('There is no project yet, so there is nothing to show.').length - 1, 7, 'three tiles and four charts');
  assert.ok(m.view().includes('Nothing has been merged in this time.'), 'the first tile has its own note');
  assert.equal(/(^|[^\d.])0%/.test(m.view()), false);
  assert.equal(find(m.box, 'h3', (h) => h.textContent === 'Notch').length, 0);
});

test('a project with records keeps its figures beside one without', async (t) => {
  const w = world(t); seed(w, { kaiju: false });
  const data = read(w);
  const m = await draw(t, data);
  const share = tile(m.box, 'Attempts that ended in a merge');
  assert.equal(share[0], 'Notch 25%3 of 12 finished attempts');
  assert.ok(share[1].startsWith('Kaiju Planner') && share[1].includes('No attempt has finished in this time.'), share[1]);
  assert.equal(share[1].includes('%'), false);
  assert.ok(tile(m.box, 'Cost per merged task')[1].includes('There is not enough yet to work out what a merged task costs.'));
  assert.equal(find(m.box, 'li', (n) => 'data-day' in n.attributes).length, 6, 'only Notch has bars');
});

test('a note is shown in its technical wording in Advanced, with the plain one a press away', async (t) => {
  const w = world(t);
  const data = read(w);
  const m = await draw(t, data, { mode: 'advanced' });
  assert.ok(m.view().includes('no counted attempts ended in range'));
  assert.equal(m.view().includes('No attempt has finished in this time.'), false);
});

// ---- Looks: tokens only, and readable in all four appearances ----------------------------------------------------------

const root = new URL('..', import.meta.url).pathname;
const css = readFileSync(`${root}web/src/styles/tokens.css`, 'utf8');
const source = readFileSync(`${root}web/src/screens/insights/Charts.tsx`, 'utf8');

function appearance(name: string): Record<string, string> {
  const m = new RegExp(`\\.t-${name} \\{([^}]*)\\}`).exec(css);
  assert.ok(m, name);
  const vars: Record<string, string> = {};
  for (const [, k, v] of m[1].matchAll(/--([\w-]+):\s*([^;]+);/g)) vars[k] = v.trim().replace(/^#([0-9a-f])([0-9a-f])([0-9a-f])$/i, '#$1$1$2$2$3$3');
  return vars;
}

test('the charts hold no raw colour and use only the tokens', () => {
  assert.equal(/#[0-9a-f]{3,8}\b|rgba?\(|hsla?\(|oklch\(|gradient/i.test(source), false, 'no colour written out');
  const tokens = new Set([...css.matchAll(/--color-([a-z0-9]+):/g)].map((m) => m[1]));
  assert.ok(tokens.has('s1') && tokens.has('mut') && tokens.has('acc'));
  const used = [...source.matchAll(/\b(?:bg|text|border|fill|stroke)-([a-z][a-z0-9]*)\b/g)].map((m) => m[1]);
  const notColours = new Set(['xs', 'sm', 'base', 'lg', 'xl', 'center', 'solid', 'dashed', 'dotted', 'b', 't', 'l', 'r', 'x', 'y']);
  const raw = used.filter((u) => !tokens.has(u) && !notColours.has(u));
  assert.deepEqual(raw, []);
  assert.equal(/<button|<a /.test(source), false, 'the charts have no targets of their own to make small');
});

for (const name of ['light', 'dark', 'amoled', 'eink']) {
  test(`${name}: bar lines and fills stand out from the surface they are on, and groups differ without colour`, () => {
    const v = appearance(name);
    // The outline of every bar and track (the muted text colour), and the ink of the plain bars.
    for (const surface of ['panel', 'sunk']) assert.ok(contrast(v.mut, v[surface]) >= 3, `outline on ${surface}: ${contrast(v.mut, v[surface]).toFixed(2)}`);
    assert.ok(contrast(v.acc, v.panel) >= 3 && contrast(v.acc, v.sunk) >= 3, 'ink bars');
    // A fill that is faint on its own (E-ink's lightest greys) is always drawn inside the outline above.
    for (const s of ['s1', 's2', 's3', 's4']) {
      const alone = contrast(v[s], v.panel) >= 3;
      assert.ok(alone || name === 'eink', `${s} on panel: ${contrast(v[s], v.panel).toFixed(2)}`);
    }
    if (name === 'eink') {
      const greys = ['s1', 's2', 's3', 's4', 'panel'].map((s) => v[s]);
      for (let i = 0; i < greys.length; i++) for (let j = i + 1; j < greys.length; j++) if (greys[i] !== greys[j]) assert.ok(contrast(greys[i], greys[j]) >= 1.5, `${greys[i]} against ${greys[j]}`);
      assert.equal(v.bw, '2px', 'lines are 2 px');
    }
  });
}

for (const look of ['light', 'eink'] as const) {
  test(`${look}: every bar segment has an outline and a look of its own (fill and line), so no group is told apart by colour alone`, async (t) => {
    const w = world(t); seed(w);
    w.phase('n', 'asleep', 1); w.phase('n', 'held', 1);
    const m = await draw(t, read(w, { asleep: true }), { appearance: look });
    const [bar] = find(m.box, 'div', (n) => n.attributes.role === 'img');
    const segments = find(bar, 'div', (n) => 'data-group' in n.attributes);
    assert.deepEqual(segments.map((s) => s.attributes['data-group']), ['waiting', 'building', 'tests', 'held', 'asleep']);
    const looks = new Set(segments.map((s) => {
      assert.match(s.attributes.class, /\bborder-mut\b/);
      assert.equal((s.style as unknown as { borderWidth: string }).borderWidth, 'var(--bw)');
      return s.attributes.class.split(' ').filter((c) => /^(bg-|border-(solid|dashed|dotted))/.test(c)).join(' ');
    }));
    assert.equal(looks.size, segments.length, 'every group in the bar looks different');
    // The legend swatches look like their segments, and every group has its word and figure beside it.
    const legend = find(labelled(m.box, 'Notch: where the time went'), 'li', () => true);
    assert.equal(legend.length, segments.length);
    for (const li of legend) assert.match(li.textContent, /^[A-Za-z ]+(\d+%|<1%)\d+(\.\d)? (h|min)$/);
  });
}
