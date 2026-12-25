// A person who looks around in an added loop is shown under "Who is in this loop" with that loop's name, and the controls
// of that person in the loop's own row are named apart from the same ones in the team's list.
import test from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import { joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import { button, loopAndTeam as loop } from './helpers/web-loop.ts';
import type { M } from './helpers/web-loop.ts';
import { find, press } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import type { ProjectLoopEntry } from '../shared/loops.ts';
import type { PersonRow } from '../web/src/screens/loop/People.tsx';

test('the team\'s list names the checking loop of who looks around there, follows a rename, and has no key for others', async (t) => {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db);
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/x.git', machine_id: machine.machine_id });
  const project = made.json.id as string;
  assert.equal((await s.call('POST', `/api/projects/${project}/finish`)).status, 200);
  const tess = await s.call('POST', `/api/projects/${project}/people`, { name: 'Tess', job_line: 'Tries the app', template: 'qa-tester', may: 'read' });
  assert.equal(tess.status, 201);
  assert.equal('checkLoop' in tess.json, false, 'only the list has it');
  const list = async () => (await s.call('GET', `/api/projects/${project}/people`)).json.people as any[];
  const checking = () => s.db.prepare(`SELECT l.id, l.name FROM people p JOIN loops l ON l.id=p.loop_id
    WHERE p.id=? AND l.of_team=1 AND l.job='check'`).get(tess.json.id) as { id: string; name: string };

  const { id, name } = checking();
  let people = await list();
  assert.equal(people.find((p) => p.id === tess.json.id).checkLoop, name);
  const builders = people.filter((p) => p.template === 'engineer');
  assert.ok(builders.length > 0);
  for (const p of builders) assert.equal('checkLoop' in p, false);

  assert.equal((await s.call('PATCH', `/api/project-loops/${id}`, { name: 'Evening walk' })).status, 200);
  people = await list();
  assert.equal(people.find((p) => p.id === tess.json.id).checkLoop, 'Evening walk');
});

const why = { code: 'loop_stopped_owner', tech: 'stopped · by the owner', plain: 'Stopped by you.' };
const entry = (id: string, name: string, o: Partial<ProjectLoopEntry> = {}): ProjectLoopEntry => ({
  id, project_id: 'p1', name, job: 'build', wakes: 'always', wakes_arg: null, state: 'stopped',
  limits: { goal: 'steady', week_share: 50, engineers_max: 2, reserve_pct: 20 }, people: [], reason: why, ...o,
});
const person = (id: string, name: string, o: Partial<PersonRow> = {}): PersonRow => ({
  id, template: 'custom', name, jobLine: `${name} does things.`, instructions: '', may: 'code', runs: 'always', runsArg: null,
  providerId: null, modelTier: 'standard', modelId: null, effort: 'medium', spendShare: 5, count: 1, working: true, sort: 1, ...o,
});

async function page(t: TestContext, mode: 'simple' | 'advanced') {
  const m = await loop(t, [], mode);
  const stored = { name: 'Daily checks' };
  const tester = () => person('t1', 'Tester', { may: 'read', template: 'qa-tester' });
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'Notch', setup_state: 'ready', state: 'stopped', reason: why }] }));
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: [entry('p1', 'Build'), entry('c1', stored.name, { job: 'check', wakes: 'daily' })] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [person('e1', 'Engineer'), { ...tester(), checkLoop: stored.name }], choices: { providers: [] } }));
  m.net.on('GET /api/project-loops/c1/people', () => ({ people: [tester()], choices: { providers: [] } }));
  await reread(m);
  return { ...m, stored };
}
async function reread(m: M) {
  const { markStale } = await import('../web/src/lib/resource.ts');
  await act(async () => markStale());
  await m.settle();
}
/** The card in the team's list, which comes after the loops' rows. */
const card = (m: M, name: string) => find(m.box, (n) => n.nodeName === 'LI' && (n.all() as Node_[]).some((x) => x.nodeName === 'H3' && x.textContent === name))!;

/** The accessible name of every button and box: its own label, else the label around it, else its text. */
function controlNames(m: M): string[] {
  const names: string[] = [];
  const walk = (n: Node_, label: string | null) => {
    const inLabel = n.nodeName === 'LABEL' ? n.textContent.trim() : label;
    if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(n.nodeName)) {
      names.push(n.attributes['aria-label'] ?? (n.nodeName === 'BUTTON' ? n.textContent.trim() : inLabel ?? ''));
    }
    for (const child of n.childNodes as Node_[]) walk(child, inLabel);
  };
  walk(m.box, null);
  return names;
}

for (const mode of ['simple', 'advanced'] as const) {
  test(`in ${mode} mode the card names the loop, controls are named apart, and the line follows a rename`, async (t) => {
    const m = await page(t, mode);
    assert.ok(card(m, 'Tester').textContent.includes('Looks around in "Daily checks".'));
    assert.equal(card(m, 'Engineer').textContent.includes('Looks around in'), false);

    await press(button(m, 'People: Daily checks'));
    await m.settle();
    const names = controlNames(m);
    for (const n of ['Working: Tester', 'Change: Tester', 'Working: Tester in "Daily checks"', 'Change: Tester in "Daily checks"']) assert.ok(names.includes(n), n);
    // Left out: "Try again" of sections this page gets no answer for, and the button of a loop's reason, which is no person's.
    const others = ['Try again', 'Show technical detail', 'Show plain wording'];
    assert.deepEqual(names.filter((n, i) => names.indexOf(n) !== i && !others.includes(n)), []);
    await press(button(m, 'Change: Tester in "Daily checks"'));
    assert.ok(button(m, 'Close: Tester in "Daily checks"'));
    assert.equal(button(m, 'Close: Tester'), undefined);

    m.stored.name = 'Evening walk';
    await reread(m);
    assert.ok(card(m, 'Tester').textContent.includes('Looks around in "Evening walk".'));
    assert.equal(m.view().includes('Daily checks'), false);
    assert.ok(button(m, 'Close: Tester in "Evening walk"'));
  });
}
