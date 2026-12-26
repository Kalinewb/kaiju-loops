// The dry run when a run of the AI simply fails at every AI step: the questions, the summary, the looks, the mock and the
// promises, with a server restart while each step has failed (geeksforgeeks.org, recovery testing). Each failed page says
// what happened and is judged for plain words, nothing made before is lost, one "Try again" goes on, and the walk still
// ends in the confirmed plan (UX: Peak-End Rule). Simple mode is walked on a phone, where the whole app is drawn; Advanced
// mode at the default width. Server, computer and page are the real ones, as in web-dry-run-walk.test.ts, and nothing
// waits for real time.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { find, props } from './helpers/web-harness.ts';
import { MODES } from './helpers/sample-walk.ts';
import type { Mode } from './helpers/sample-walk.ts';
import type { FakeScript } from '../runner/adapters/fake.ts';
import { usd } from '../shared/insights.ts';
import { all, one } from './helpers/engine.ts';
import {
  ADD, ANSWER, ASSUMED, CONFIRMED, DONE, EXTRA, IDEA, LEFT_OUT, SEE, STEPS, SUMMARY, WHERE, WHO,
  nothingStarted, planItems, reported, runs, visit, world,
} from './helpers/dry-run.ts';

/** As `runs`, but each run fails first and is asked again. Every run costs another amount. */
const failingRuns = (): FakeScript[] => runs().flatMap((run, i): FakeScript[] => [
  { ...run, state: 'error', usage: { costUsd: 0.01 * 4 ** i } },
  { ...run, usage: { costUsd: 0.02 * 4 ** i } },
]);

async function walk(t: TestContext, mode: Mode) {
  const width = mode === 'simple' ? 390 : undefined;
  const wording = mode === 'advanced' ? 'tech' : 'plain';
  const w = await world(t, { runs: failingRuns() });
  let p = await visit(w, mode, { width });
  const idea = () => find(p.part('start-talk')!, (n) => n.nodeName === 'TEXTAREA')!;
  const jobs = () => all(w.s.db, 'SELECT 1 FROM jobs').length;
  const read = async (path: string) => {
    const r = await w.s.call('GET', path);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };

  /**
   * The step `id` says that its run failed, and `kept` holds what was made before. The server is then restarted and the
   * page opened again shows the same; one "Try again" makes one job, which the computer does.
   */
  const failedAt = async (id: string, path: string, code: string, where: string, kept: () => void) => {
    const { failure } = await read(path);
    assert.equal(failure.code, code);
    assert.doesNotMatch(failure.plain, /limit/i);
    const failedPage = () => {
      assert.ok(p.text(id).includes(failure[wording]), p.text(id));
      if (mode === 'simple') assert.ok(!p.text(id).includes(failure.tech), p.text(id));
      assert.deepEqual(p.shown(), STEPS.slice(0, STEPS.indexOf(id) + 1));
      p.check(`${mode}: the failed ${id}`, p.part(id));
      assert.throws(() => p.check('unsaid'), /a read offers to be tried again/);
      kept();
    };
    failedPage();
    const before = STEPS.map(p.text);
    const made = jobs();

    await w.leave();
    await w.restart();
    p = await visit(w, mode, { width, failed: id });
    failedPage();
    assert.deepEqual(STEPS.map(p.text), before, `${where}: the page opened again differs`);
    assert.deepEqual(p.asked.filter((a) => !a.startsWith('GET ')), [], `${where}: opening the page sends more than reads`);
    assert.equal(jobs(), made, `${where}: opening the page made a job`);
    assert.equal(await w.runner.runOnce(), false, `${where}: a job waits`);

    await p.click('Try again');
    assert.equal(jobs(), made + 1, `${where}: not one job`);
    await p.work(where);
    assert.equal(p.button('Try again'), undefined);
  };

  const ideaStays = () => assert.equal(props(idea()).value, IDEA);
  const answerStays = () => { ideaStays(); assert.ok(p.text('start-talk').includes(ANSWER), p.text('start-talk')); };
  const summaryStays = () => {
    for (const line of [SUMMARY.name, SUMMARY.text, SUMMARY.first_steps[0]!, ASSUMED]) assert.ok(p.text('start-talk').includes(line), line);
  };
  const lookStays = () => { answerStays(); summaryStays(); assert.ok(p.button('Take back: Big cards'), 'the chosen look is still chosen'); };
  const mockStays = () => {
    lookStays();
    assert.ok(p.mockShown().includes('Remind me in the morning'));
    assert.equal(p.button(`Keep: ${EXTRA}`)!.attributes['aria-pressed'], 'true');
  };

  // 1. The idea. The run for the questions fails.
  await p.type(idea(), IDEA);
  await p.click('Ask me questions');
  await p.work('the failed questions', { failed: 'start-talk' });
  const { id: draft } = one<{ id: string }>(w.s.db, 'SELECT id FROM projects');
  const talk = `/api/projects/${draft}/start-talk`;
  await failedAt('start-talk', talk, 'start_talk_failed', 'the questions', ideaStays);

  // 2. The answers. The run for the summary fails.
  await p.type(p.field(WHO), ANSWER);
  await p.click(`Decide for me: ${WHERE}`);
  await p.click('Send answers');
  await p.work('the failed summary', { failed: 'start-talk' });
  await failedAt('start-talk', talk, 'start_talk_failed', 'the summary', answerStays);
  const { payload } = one<{ payload: string }>(w.s.db,
    "SELECT payload FROM jobs WHERE json_extract(payload,'$.role_name')='start' ORDER BY created_at DESC, rowid DESC LIMIT 1");
  assert.ok((JSON.parse(payload) as { prompt: string }).prompt.includes(ANSWER), 'the answer is not asked with again');
  summaryStays();
  await p.click('Use this summary');

  // 3. The looks.
  await p.click('Draw three examples');
  await p.work('the failed looks', { failed: 'choose-look' });
  await failedAt('choose-look', `/api/projects/${draft}/looks`, 'looks_failed', 'the looks', () => { answerStays(); summaryStays(); });
  await p.click('Choose this look: Big cards');

  // 4. The mock.
  await p.click('Make the mock');
  await p.work('the failed mock', { failed: 'try-mock' });
  await failedAt('try-mock', `/api/projects/${draft}/mock`, 'mock_failed', 'the mock', lookStays);
  await p.click(`Keep: ${EXTRA}`);

  // 5. The promises, then Confirm.
  await p.click('Write the promises');
  await p.work('the failed promises', { failed: 'check-promises' });
  await failedAt('check-promises', `/api/projects/${draft}/promises`, 'promises_failed', 'the promises', mockStays);
  assert.deepEqual(p.shown(), STEPS);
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
  // Every step's cost is that of all its runs, the failed one too.
  for (const [path, role, cost] of [['start-talk', 'start', '$0.15'], ['looks', 'looks', '$0.48'], ['mock', 'mock', '$1.92'], ['promises', 'promises', '$7.68']] as const) {
    const { cost_usd } = await read(`/api/projects/${draft}/${path}`);
    assert.equal(cost_usd, reported(w, role), role);
    assert.equal(usd(cost_usd, true), cost, role);
  }
  assert.equal(await w.runner.runOnce(), false, 'a job is left over');
  nothingStarted(w, ['start', 'start', 'start', 'start', 'looks', 'looks', 'mock', 'mock', 'promises', 'promises']);
}

for (const mode of MODES) {
  const where = mode === 'simple' ? 'on a phone, ' : '';
  test(`${mode}: ${where}the dry run goes on after a failed run at every step, across server restarts`, (t) => walk(t, mode));
}
