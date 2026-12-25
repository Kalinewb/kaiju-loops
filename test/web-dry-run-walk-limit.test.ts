// The dry run when things go wrong while the mock is made: the AI provider reaches its usage limit, and the server is
// restarted, as an update does it (geeksforgeeks.org, recovery testing). Nothing made before may be lost, every wait says
// why, and the walk still ends in the confirmed plan (UX: Peak-End Rule). Simple mode is walked on a phone, where the
// whole app is drawn; Advanced mode at the default width. Server, computer and page are the real ones, as in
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

/** As `runs`, but the first mock ends with a usage limit, so a second mock is made. */
const limitedRuns = (resetsAt: number): FakeScript[] => {
  const [questions, summary, looks, mock, promises] = runs() as [FakeScript, FakeScript, FakeScript, FakeScript, FakeScript];
  const limited: FakeScript = { ...mock, state: 'limit', limit: { window: 'five_hour', resetsAt } };
  return [questions, summary, looks, limited, { usage: { costUsd: 0.32 } }, promises];
};

async function walk(t: TestContext, mode: Mode) {
  const width = mode === 'simple' ? 390 : undefined;
  const wording = mode === 'advanced' ? 'tech' : 'plain';
  const resetsAt = Date.now() + 60 * 60_000;
  let meanwhile: (() => Promise<void>) | undefined;
  const w = await world(t, { runs: limitedRuns(resetsAt), during: () => meanwhile?.() });
  let p = await visit(w, mode, { width });

  // 1. The idea, the questions, the summary and the look, as in the first walk.
  const idea = () => find(p.part('start-talk')!, (n) => n.nodeName === 'TEXTAREA')!;
  await p.type(idea(), IDEA);
  await p.click('Ask me questions');
  await p.work('the questions');
  await p.type(p.field(WHO), ANSWER);
  await p.click(`Decide for me: ${WHERE}`);
  await p.click('Send answers');
  await p.work('the summary');
  await p.click('Use this summary');
  const project = one<{ id: string }>(w.s.db, 'SELECT id FROM projects');
  await p.click('Draw three examples');
  await p.work('the looks');
  await p.click('Choose this look: Big cards');

  const mockNow = async () => {
    const r = await w.s.call('GET', `/api/projects/${project.id}/mock`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json;
  };
  const queuedMocks = () => all(w.s.db, "SELECT 1 FROM jobs WHERE state='queued' AND json_extract(payload,'$.role_name')='mock'").length;
  const writes = () => p.asked.filter((a) => !a.startsWith('GET '));

  // The first mock ends with a usage limit. The page says so, and everything made before is still there.
  await p.click('Make the mock');
  await p.work('the usage limit', { failed: 'try-mock' });
  const { failure } = await mockNow();
  assert.equal(failure.code, 'mock_limit');
  assert.match(failure[wording], /limit/);
  assert.ok(failure.plain.includes(timeOfDay(resetsAt)), `${failure.plain}: not the time the limit lifts`);
  const failedPage = () => {
    assert.deepEqual(p.shown(), STEPS.slice(0, 3));
    assert.ok(p.text('try-mock').includes(failure[wording]), p.text('try-mock'));
    assert.ok(p.button('Try again'));
    for (const line of [SUMMARY.name, SUMMARY.text, SUMMARY.first_steps[0]!, ASSUMED]) assert.ok(p.text('start-talk').includes(line), line);
    assert.ok(p.button('Take back: Big cards'), 'the chosen look is still chosen');
    assert.equal(p.button('Write the promises'), undefined);
  };
  failedPage();
  const before = STEPS.map(p.text);

  // 2. The server restarts. The page opened again shows the same, and opening it sends nothing but reads.
  await w.leave();
  await w.restart();
  p = await visit(w, mode, { width, failed: 'try-mock' });
  failedPage();
  assert.deepEqual(STEPS.map(p.text), before);
  assert.equal(props(idea()).value, IDEA);
  assert.deepEqual(writes(), [], 'opening the page sends nothing');
  assert.equal(await w.runner.runOnce(), false, 'opening the page made a job');

  // 3. 'Try again' queues one mock. After a restart before the computer takes it, the page says why it waits.
  await p.click('Try again');
  assert.equal(queuedMocks(), 1);
  await w.leave();
  await w.restart();
  p = await visit(w, mode, { width });
  const waiting = await mockNow();
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.wait.code, 'mock_wait_pickup');
  assert.ok(p.text('try-mock').includes(waiting.wait[wording]), p.text('try-mock'));
  assert.equal(queuedMocks(), 1);

  // 4. The server restarts while the provider is making the mock. In Simple mode it then goes away once more and is
  // still away when the mock is done, so that only the computer's next heartbeat can bring the result.
  const stillAway = mode === 'simple';
  let afterRestart = '';
  meanwhile = async () => {
    await w.restart();
    await p.reread('after a restart while the mock is made');
    afterRestart = p.text('try-mock');
    if (stillAway) await w.stopServer();
  };
  assert.equal(await w.runner.runOnce(), true, 'no mock waits');
  meanwhile = undefined;
  w.unbroken();
  assert.ok(afterRestart.includes('Making the mock'), afterRestart);
  if (stillAway) {
    assert.equal(w.runner.client.unfinished().length, 1, 'the computer keeps the result it could not send');
    await w.startServer();
  }
  await w.runner.beat();
  await p.reread('the mock');
  assert.deepEqual(p.shown(), STEPS.slice(0, 4));
  assert.ok(p.mockShown().includes('Remind me in the morning'));
  assert.deepEqual(writes(), [], 'the mock arrives without another press');

  // 5. Keep, the promises and Confirm.
  await p.click(`Keep: ${EXTRA}`);
  assert.equal(p.button(`Keep: ${EXTRA}`)!.attributes['aria-pressed'], 'true');
  const mock = await mockNow();
  assert.equal(mock.cost_usd, reported(w, 'mock'));
  assert.equal(usd(mock.cost_usd, true), '$0.40', 'the cost of both runs');
  await p.click('Write the promises');
  await p.work('the promises');
  assert.deepEqual(p.shown(), STEPS);
  await p.click('Confirm the plan');
  assert.ok(p.text('confirm-plan').includes(CONFIRMED), p.text('confirm-plan'));
  assert.deepEqual(await planItems(w, project.id), {
    items: [
      ['part', 'Today', 'owner'], ['part', 'Add a task', 'owner'], ['part', EXTRA, 'ai'],
      ['promise', SEE, 'ai'], ['promise', ADD, 'ai'], ['promise', DONE, 'ai'],
      ['not_included', LEFT_OUT, 'ai'],
    ],
    dropped: [],
  });
  assert.equal(await w.runner.runOnce(), false, 'a job is left over');
  nothingStarted(w, ['start', 'start', 'looks', 'mock', 'mock', 'promises']);
}

for (const mode of MODES) {
  const where = mode === 'simple' ? 'on a phone, ' : '';
  test(`${mode}: ${where}the dry run survives a usage limit and server restarts while the mock is made`, (t) => walk(t, mode));
}
