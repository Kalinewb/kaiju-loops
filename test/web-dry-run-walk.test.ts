// The whole dry run in one walk (docs/PRODUCT.md "From idea to a working app", steps 1 to 5): from the idea to the
// confirmed plan, pressing the page's own buttons. Nothing stands in for another part: the server, the computer's runner
// and /setup are the real ones, and only the AI provider is the practice one. Each step has its own tests; this one proves
// that they fit together (UX: Peak-End Rule, the whole path is what a person remembers).
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { find, props } from './helpers/web-harness.ts';
import { MODES } from './helpers/sample-walk.ts';
import type { Mode } from './helpers/sample-walk.ts';
import { usd } from '../shared/insights.ts';
import { words } from '../shared/words.ts';
import { one } from './helpers/engine.ts';
import {
  ADD, ANSWER, ASSUMED, CHANGED, CONFIRMED, DONE, EXTRA, IDEA, LEFT_OUT, OWN, SEE, STEPS, SUMMARY, WHERE, WHO,
  nothingStarted, planItems, reported, visit, world,
} from './helpers/dry-run.ts';

async function walk(t: TestContext, mode: Mode, keep: boolean) {
  const w = await world(t);
  let p = await visit(w, mode);

  // 1. Tell: the idea, one question answered and one left to the app, the summary, and using it.
  assert.deepEqual(p.shown(), STEPS.slice(0, 1));
  const idea = () => find(p.part('start-talk')!, (n) => n.nodeName === 'TEXTAREA')!;
  await p.type(idea(), IDEA);
  await p.click('Ask me questions');
  assert.deepEqual(p.shown(), STEPS.slice(0, 1));
  await p.work('the questions');
  await p.type(p.field(WHO), ANSWER);
  await p.click(`Decide for me: ${WHERE}`);
  await p.click('Send answers');
  assert.deepEqual(p.shown(), STEPS.slice(0, 1));
  await p.work('the summary');
  assert.deepEqual(p.shown(), STEPS.slice(0, 2));
  for (const line of [SUMMARY.name, SUMMARY.text, SUMMARY.first_steps[0]!, ASSUMED]) assert.ok(p.text('start-talk').includes(line), line);
  assert.equal(p.costIn('start-talk'), usd(reported(w, 'start'), true));
  assert.equal(p.costIn('start-talk'), '$0.03');
  await p.click('Use this summary');
  const project = one<{ id: string; name: string }>(w.s.db, 'SELECT id, name FROM projects');
  assert.equal(project.name, SUMMARY.name);

  // 2. Choose a look.
  await p.click('Draw three examples');
  assert.deepEqual(p.shown(), STEPS.slice(0, 2));
  await p.work('the looks');
  assert.equal(p.costIn('choose-look'), usd(reported(w, 'looks'), true));
  assert.equal(p.costIn('choose-look'), '$0.04');
  assert.deepEqual(p.shown(), STEPS.slice(0, 2), 'no mock before a look is chosen');
  await p.click('Choose this look: Big cards');
  assert.deepEqual(p.shown(), STEPS.slice(0, 3));

  // 3. Try the mock.
  await p.click('Make the mock');
  assert.deepEqual(p.shown(), STEPS.slice(0, 3));
  await p.work('the mock');
  assert.deepEqual(p.shown(), STEPS.slice(0, 4));
  assert.ok(p.text('try-mock').includes(`You didn't ask for this${EXTRA}`), p.text('try-mock'));
  assert.equal(props(p.button('Write the promises')!).disabled, true, 'the added part is not decided yet');
  const mock = (await w.s.call('GET', `/api/projects/${project.id}/mock`)).json;
  assert.equal(mock.cost_usd, reported(w, 'mock'));
  assert.equal(usd(mock.cost_usd, true), '$0.08');
  // The page names no cost under the mock yet; one that it does name must be this one.
  assert.ok([undefined, '$0.08'].includes(p.costIn('try-mock')), p.costIn('try-mock'));

  // The page is left and opened again: it goes on where it was, and nothing is asked for again.
  await w.leave();
  p = await visit(w, mode);
  assert.deepEqual(p.shown(), STEPS.slice(0, 4));
  assert.equal(props(idea()).value, IDEA);
  assert.ok(p.text('start-talk').includes(SUMMARY.text));
  assert.ok(p.button('Take back: Big cards'), 'the chosen look is still chosen');
  assert.ok(p.mockShown().includes('Remind me in the morning'));
  assert.deepEqual(p.asked.filter((a) => !a.startsWith('GET ')), [], 'opening the page sends nothing');
  assert.equal(await w.runner.runOnce(), false, 'opening the page made a job');

  const choice = keep ? 'Keep' : 'Remove';
  await p.click(`${choice}: ${EXTRA}`);
  assert.equal(p.button(`${choice}: ${EXTRA}`)!.attributes['aria-pressed'], 'true');
  // A removed part is still in the page's text, and hidden by the app's own style.
  assert.equal(p.mockShown().includes('[id="reminder"]{display:none!important}'), !keep);

  // 4. Check the promises: written, one changed and one added.
  await p.click('Write the promises');
  assert.deepEqual(p.shown(), STEPS.slice(0, 4));
  await p.work('the promises');
  assert.deepEqual(p.shown(), STEPS);
  assert.equal(p.costIn('check-promises'), usd(reported(w, 'promises'), true));
  assert.equal(p.costIn('check-promises'), '$0.16');
  await p.click(`Change: ${ADD}`);
  await p.type(p.field('Change this sentence'), CHANGED);
  await p.click('Save');
  await p.type(p.field('Add to what your app will do'), OWN);
  await p.click('Add');

  // 5. Confirm the plan.
  const expected = [
    ['part', 'Today', 'owner'], ['part', 'Add a task', 'owner'], ...(keep ? [['part', EXTRA, 'ai']] : []),
    ['promise', SEE, 'ai'], ['promise', CHANGED, 'owner'], ['promise', DONE, 'ai'], ['promise', OWN, 'owner'],
    ['not_included', LEFT_OUT, 'ai'],
  ];
  assert.ok(!p.text('confirm-plan').includes(CONFIRMED));
  assert.deepEqual((await planItems(w, project.id)).items, []);
  assert.equal(p.text('confirm-plan').includes(EXTRA), keep);
  await p.click('Confirm the plan');
  assert.ok(p.text('confirm-plan').includes(CONFIRMED), p.text('confirm-plan'));
  assert.deepEqual(await planItems(w, project.id), { items: expected, dropped: [] });

  // Undo takes the items away and brings the button back.
  const note = words('confirm_added', { n: expected.length })[mode === 'advanced' ? 'tech' : 'plain'];
  const message = find(p.box, (n) => n.attributes.role === 'status' && n.textContent.startsWith(note));
  assert.ok(message, `no message "${note}"`);
  await p.click('Undo', message);
  assert.deepEqual(await planItems(w, project.id), { items: [], dropped: [] });
  assert.ok(!p.text('confirm-plan').includes(CONFIRMED));
  await p.click('Confirm the plan');
  assert.ok(p.text('confirm-plan').includes(CONFIRMED), p.text('confirm-plan'));
  assert.deepEqual(p.shown(), STEPS);
  assert.deepEqual(await planItems(w, project.id), { items: expected, dropped: [] });

  assert.equal(await w.runner.runOnce(), false, 'a job is left over');
  nothingStarted(w);
}

for (const mode of MODES) {
  test(`${mode}: from the idea to the confirmed plan, keeping what the AI added`, (t) => walk(t, mode, true));
  test(`${mode}: from the idea to the confirmed plan, removing what the AI added`, (t) => walk(t, mode, false));
}
