// The dry run when the AI provider reaches its usage limit at the other three AI steps: the summary (the second round of
// the start talk), the looks and the promises (the mock is in web-dry-run-walk-limit.test.ts; geeksforgeeks.org, recovery
// testing). Each failed page says why and is judged for plain words, nothing made before is lost, one "Try again" goes on,
// and the walk still ends in the confirmed plan (UX: Peak-End Rule). Server, computer and page are the real ones, as in
// web-dry-run-walk.test.ts, and nothing waits for real time.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { find, props } from './helpers/web-harness.ts';
import { MODES } from './helpers/sample-walk.ts';
import type { Mode } from './helpers/sample-walk.ts';
import type { FakeScript } from '../runner/adapters/fake.ts';
import { usd } from '../shared/insights.ts';
import { timeOfDay } from '../shared/time-of-day.ts';
import { all, one } from './helpers/engine.ts';
import {
  ADD, ANSWER, ASSUMED, CONFIRMED, DONE, EXTRA, IDEA, LEFT_OUT, SEE, STEPS, SUMMARY, WHERE, WHO,
  nothingStarted, planItems, reported, runs, visit, world,
} from './helpers/dry-run.ts';

/** As `runs`, but the summary, the looks and the promises each end with a usage limit first, and are asked again. */
const limitedRuns = (resetsAt: number): FakeScript[] => {
  const [questions, summary, looks, mock, promises] = runs() as [FakeScript, FakeScript, FakeScript, FakeScript, FakeScript];
  const limited = (run: FakeScript): FakeScript => ({ ...run, state: 'limit', limit: { window: 'five_hour', resetsAt } });
  return [
    questions,
    limited(summary), { ...summary, usage: { costUsd: 0.32 } },
    limited(looks), { usage: { costUsd: 0.64 } },
    mock,
    limited(promises), { usage: { costUsd: 1.28 } },
  ];
};

async function walk(t: TestContext, mode: Mode) {
  const width = mode === 'simple' ? 390 : undefined;
  const wording = mode === 'advanced' ? 'tech' : 'plain';
  const resetsAt = Date.now() + 60 * 60_000;
  const w = await world(t, { runs: limitedRuns(resetsAt) });
  const p = await visit(w, mode, { width });
  const idea = () => find(p.part('start-talk')!, (n) => n.nodeName === 'TEXTAREA')!;
  const jobs = () => all(w.s.db, 'SELECT 1 FROM jobs').length;
  const read = async (path: string) => {
    const r = await w.s.call('GET', path);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };

  /** The step `id` says why it got nothing, no later step is shown, and the judge takes the page only as its failure. */
  const failedAt = async (id: string, path: string, code: string) => {
    const { failure } = await read(path);
    assert.equal(failure.code, code);
    assert.match(failure[wording], /limit/);
    assert.ok(failure.plain.includes(timeOfDay(resetsAt)), `${failure.plain}: not the time the limit lifts`);
    assert.ok(p.text(id).includes(failure[wording]), p.text(id));
    assert.deepEqual(p.shown(), STEPS.slice(0, STEPS.indexOf(id) + 1));
    p.check(`${mode}: the failed ${id}`, p.part(id));
    assert.throws(() => p.check('unsaid'), /a read offers to be tried again/);
    // At the first step no other step is shown, so a part of the page without the button is tried at every step too.
    assert.throws(() => p.check('elsewhere', idea()), /"Try again" is not in the failed step/);
    for (const other of p.shown().filter((s) => s !== id)) {
      assert.throws(() => p.check('wrong step', p.part(other)), /"Try again" is not in the failed step/, other);
    }
  };
  /** One press on "Try again", before the limit lifts, makes one job, and the computer takes it at once. */
  const again = async (where: string) => {
    const before = jobs();
    await p.click('Try again');
    assert.equal(jobs(), before + 1, `${where}: not one job`);
    await p.work(where);
    assert.equal(p.button('Try again'), undefined);
  };
  const summaryStays = () => {
    for (const line of [SUMMARY.name, SUMMARY.text, SUMMARY.first_steps[0]!, ASSUMED]) assert.ok(p.text('start-talk').includes(line), line);
  };

  // 1. The idea and the questions. The summary ends with a usage limit: the idea and the answer are still there.
  await p.type(idea(), IDEA);
  await p.click('Ask me questions');
  await p.work('the questions');
  await p.type(p.field(WHO), ANSWER);
  await p.click(`Decide for me: ${WHERE}`);
  await p.click('Send answers');
  await p.work('the usage limit at the summary', { failed: 'start-talk' });
  const { id: draft } = one<{ id: string }>(w.s.db, 'SELECT id FROM projects');
  await failedAt('start-talk', `/api/projects/${draft}/start-talk`, 'start_talk_limit');
  assert.equal(props(idea()).value, IDEA);
  assert.ok(p.text('start-talk').includes(ANSWER), p.text('start-talk'));
  await again('the summary');
  const { payload } = one<{ payload: string }>(w.s.db,
    "SELECT payload FROM jobs WHERE json_extract(payload,'$.role_name')='start' ORDER BY created_at DESC, rowid DESC LIMIT 1");
  assert.ok((JSON.parse(payload) as { prompt: string }).prompt.includes(ANSWER), 'the answer is not asked with again');
  summaryStays();
  await p.click('Use this summary');

  // 2. The looks end with a usage limit: the summary is still there.
  await p.click('Draw three examples');
  await p.work('the usage limit at the looks', { failed: 'choose-look' });
  await failedAt('choose-look', `/api/projects/${draft}/looks`, 'looks_limit');
  summaryStays();
  await again('the looks');
  await p.click('Choose this look: Big cards');

  // 3. The mock, the choice on what was added, and the promises end with a usage limit: all of it is still there.
  await p.click('Make the mock');
  await p.work('the mock');
  await p.click(`Keep: ${EXTRA}`);
  await p.click('Write the promises');
  await p.work('the usage limit at the promises', { failed: 'check-promises' });
  await failedAt('check-promises', `/api/projects/${draft}/promises`, 'promises_limit');
  summaryStays();
  assert.ok(p.button('Take back: Big cards'), 'the chosen look is still chosen');
  assert.ok(p.mockShown().includes('Remind me in the morning'));
  assert.equal(p.button(`Keep: ${EXTRA}`)!.attributes['aria-pressed'], 'true');
  await again('the promises');
  assert.deepEqual(p.shown(), STEPS);

  // 4. Confirm. Every step's cost is that of all its runs, the limited one too.
  await p.click('Confirm the plan');
  assert.ok(p.text('confirm-plan').includes(CONFIRMED), p.text('confirm-plan'));
  assert.deepEqual(await planItems(w, draft), {
    items: [
      ['part', 'Today', 'owner'], ['part', 'Add a task', 'owner'], ['part', EXTRA, 'ai'],
      ['promise', SEE, 'ai'], ['promise', ADD, 'ai'], ['promise', DONE, 'ai'],
      ['not_included', LEFT_OUT, 'ai'],
    ],
    dropped: [],
  });
  for (const [path, role, cost] of [['start-talk', 'start', '$0.35'], ['looks', 'looks', '$0.68'], ['mock', 'mock', '$0.08'], ['promises', 'promises', '$1.44']] as const) {
    const { cost_usd } = await read(`/api/projects/${draft}/${path}`);
    assert.equal(cost_usd, reported(w, role), role);
    assert.equal(usd(cost_usd, true), cost, role);
  }
  assert.equal(await w.runner.runOnce(), false, 'a job is left over');
  nothingStarted(w, ['start', 'start', 'start', 'looks', 'looks', 'mock', 'promises', 'promises']);
}

for (const mode of MODES) {
  const where = mode === 'simple' ? 'on a phone, ' : '';
  test(`${mode}: ${where}the dry run goes on after a usage limit at the summary, the looks and the promises`, (t) => walk(t, mode));
}
