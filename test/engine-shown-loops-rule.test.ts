// Which loops the owner is shown is one rule (SHOWN_LOOP): every loop but a team's checking loop with nobody in it. The
// list of a project's loops, Now's line when no task moves and the Undo of a new project answer by it, and the refused
// Undo names the first loop that is the owner's.
import test from 'node:test';
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { seedPresets } from '../server/presets-seed.ts';
import type { NowAnswer } from '../shared/now.ts';
import { words } from '../shared/words.ts';
import { all, joinMachine } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const TODAY = 'You added or changed a loop in this project, so it was kept. Nothing was changed.';
const named = (name: string) => `You added or changed the loop "${name}" in this project, so it was kept. Nothing was changed.`;
/** The loop made for a translator, who looks at every 10 merges. */
const MADE = 'Checks every 10 merges';

async function server(t: TestContext) {
  const s = setup();
  t.after(s.close);
  seedPresets(s.db);
  await s.login();
  const machine = joinMachine(s.db).machine_id;
  const ok = async (reply: Promise<Reply>) => {
    const r = await reply;
    assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.json));
    return r;
  };
  const made = await ok(s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git', machine_id: machine }));
  const id = made.json.id as string;
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  const loops = async () => (await ok(s.call('GET', `/api/projects/${id}/loops`))).json.loops as any[];
  const idle = async () => ((await ok(s.call('GET', `/api/now?since=0&project=${id}`))).json as NowAnswer).figures.idle;
  const addLooker = async () => {
    const r = await ok(s.call('POST', `/api/projects/${id}/people`, { template: 'translator', name: 'Tia', job_line: 'Translates' }));
    const loop = all<{ id: string }>(s.db, 'SELECT id FROM loops WHERE name IN (?, ?)', MADE, 'Words')[0];
    assert.ok(loop, 'they are in a checking loop');
    return { person: r.json.id as string, adding: r.headers.get('x-change-id')!, loop: loop.id };
  };
  const rename = (loop: string, name: string) => ok(s.call('PATCH', `/api/project-loops/${loop}`, { name }));
  const addLoop = async (body: object) => (await ok(s.call('POST', `/api/projects/${id}/loops`, body))).json.id as string;
  const run = (loop: string) => s.db.prepare("UPDATE loops SET state='running' WHERE id=?").run(loop);
  const refusal = async () => {
    const r = await undo(made.headers.get('x-change-id')!);
    assert.equal(r.status, 409, JSON.stringify(r.json));
    assert.equal(r.json.code, 'project_has_loop');
    return r.json.error as string;
  };
  const gone = async () => { await ok(undo(made.headers.get('x-change-id')!)); };
  return { ...s, id, ok, undo, loops, idle, addLooker, rename, addLoop, run, refusal, gone };
}
type Server = Awaited<ReturnType<typeof server>>;

/** A renamed team's checking loop that runs: its name is the owner's, so only being shown decides whether it counts. */
async function teamLoopOfOwner(s: Server) {
  const p = await s.addLooker();
  await s.rename(p.loop, 'Words');
  s.run(p.loop);
  return p;
}

const CASES: [string, boolean, (s: Server) => Promise<string>][] = [
  ['a team’s checking loop with nobody', false, async (s) => {
    const p = await teamLoopOfOwner(s);
    await s.ok(s.undo(p.adding));
    s.run(p.loop);
    return p.loop;
  }],
  ['a team’s checking loop with a resting person', true, async (s) => {
    const p = await teamLoopOfOwner(s);
    await s.ok(s.call('PATCH', `/api/people/${p.person}`, { working: false }));
    return p.loop;
  }],
  ['a team’s checking loop with a working person', true, async (s) => (await teamLoopOfOwner(s)).loop],
  ['an empty checking loop the owner added', true, async (s) => {
    const loop = await s.addLoop({ name: 'Words', job: 'check', wakes: 'on_ask' });
    s.run(loop);
    return loop;
  }],
];

for (const [label, counts, arrange] of CASES) {
  test(`the list, Now and the Undo agree on ${label}`, async (t) => {
    const s = await server(t);
    const loop = await arrange(s);
    assert.equal((await s.loops()).some((l) => l.id === loop), counts, 'the list');
    const w = words(counts ? 'idle_only_checks' : 'idle_no_loop');
    assert.deepEqual(await s.idle(), { tech: w.tech, plain: w.plain }, 'Now');
    if (counts) assert.equal(await s.refusal(), named('Words'), 'the Undo');
    else await s.gone();
  });
}

test('with two loops of the owner the refusal names the one that stands first in the list', async (t) => {
  const s = await server(t);
  await s.addLoop({ name: 'Errands', job: 'maintain' });
  const chores = await s.addLoop({ name: 'Chores', job: 'maintain' });
  assert.equal(await s.refusal(), named('Errands'));
  s.db.prepare('UPDATE loops SET sort=0 WHERE id=?').run(chores);
  const listed = (await s.loops()).filter((l) => l.id !== s.id);
  assert.equal(listed[0].name, 'Chores');
  assert.equal(await s.refusal(), named('Chores'));
});

test('a name with quotes or of the greatest length gives a whole sentence, and no name gives the sentence without one', async (t) => {
  const s = await server(t);
  const loop = await s.addLoop({ name: 'The "quick" loop', job: 'maintain' });
  assert.equal(await s.refusal(), named('The "quick" loop'));
  const long = 'x'.repeat(60);
  await s.rename(loop, long);
  assert.equal(await s.refusal(), named(long));
  assert.equal((await s.call('PATCH', `/api/project-loops/${loop}`, { name: `${long}x` })).status, 400, '60 is the greatest length');
  assert.equal(words('project_has_loop').plain, TODAY);
  assert.equal(words('project_has_loop', { name: '  ' }).plain, TODAY);
});

test('a person added again joins the empty checking loop of their moment, which takes the Build loop’s state', async (t) => {
  const s = await server(t);
  const first = await s.addLooker();
  await s.ok(s.undo(first.adding));
  s.run(s.id);
  const again = await s.addLooker();
  assert.equal(again.loop, first.loop);
  const state = (id: string) => all<{ state: string }>(s.db, 'SELECT state FROM loops WHERE id=?', id)[0].state;
  assert.equal(state(again.loop), 'running');
  assert.equal(all(s.db, "SELECT id FROM loops WHERE job='check'").length, 1, 'no second loop is made');
});
