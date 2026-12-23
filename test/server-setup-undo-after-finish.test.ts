// Undo of a chosen look, a choice on the mock or a promise keeps the rule of its route (server/engine/setup-undo.ts): once
// the project is set up it is refused and nothing changes; when the finish is taken back, it works again.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import type { PromiseLine } from '../shared/promise-list.ts';
import type { ClaimedJob, JobResult } from '../shared/runner-api.ts';
import { words } from '../shared/words.ts';
import type { WordCode, WordParams } from '../shared/words.ts';
import { all, joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';
import type { Reply } from './helpers/server.ts';

const SUMMARY = { name: 'Recipe box', text: 'A place to keep your recipes.', first_steps: ['Add a recipe'], stage: 'prototype', assumptions: [] };
const look = (name: string) => ({ name, line: `${name}, in one line.`, css: 'body{padding:8px}', html: `<main><h1>${name}</h1></main>` });
const MOCK = {
  css: 'body{padding:8px}',
  screens: [
    { id: 'list', title: 'Recipes', html: '<main><h1>Recipes</h1><label for="vm-go-add">Add one</label></main>' },
    { id: 'add', title: 'Add a recipe', html: '<main><div id="timer">Timer</div></main>' },
  ],
  added: [{ screen: 'add', part: 'timer', text: 'A cooking timer.' }],
};
const PROMISES = { promises: ['You can add a recipe.', 'You can see your recipes.', 'You can use a cooking timer.'], not_included: ['You cannot pay for anything in the app.'] };

/** A logged-in owner, a ready machine with a working AI provider, and a draft project whose screens are drawn. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const ctx = s.app.engine;
  const machineId = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machineId);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machineId);
  const made = await s.call('POST', '/api/projects', {});
  const id = made.json.id as string;
  const addChange = made.headers.get('x-change-id')!;
  const claim = () => claimWork(ctx, machineId, { free_engineer_slots: 1, free_test_slots: 1 })!;
  const finishJob = (job: ClaimedJob, result: JobResult) => finishWork(ctx, machineId, job.id, { result });
  const call = async (method: string, url: string, body?: unknown) => {
    const r = await s.call(method, `/api/projects/${id}${url}`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  const changeOf = async (method: string, url: string, body?: unknown) => (await call(method, url, body)).headers.get('x-change-id')!;
  const undo = (changeId: string) => s.call('POST', `/api/undo/${changeId}`);
  /** An Undo that is taken; returns the id that puts the change back. */
  const undone = async (changeId: string) => {
    const r = await undo(changeId);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };
  const finishSetup = async () => {
    await call('PATCH', '', { name: 'Recipe box', repo_url: 'https://example.test/recipes.git' });
    return changeOf('POST', '/finish');
  };
  await call('POST', '/start-talk', { idea: 'A place for my recipes' });
  finishJob(claim(), { outcome: 'ok', answer: { questions: [], summary: SUMMARY } });
  await call('POST', '/looks', {});
  finishJob(claim(), { outcome: 'ok', answer: { looks: [look('Calm list'), look('Big cards'), look('Dense table')] } });
  return { s, id, addChange, claim, finishJob, call, changeOf, undo, undone, finishSetup };
}
type World = Awaited<ReturnType<typeof world>>;

async function mocked(t: test.TestContext) {
  const w = await world(t);
  await w.call('POST', '/looks/choose', { look: 0 });
  await w.call('POST', '/mock', {});
  w.finishJob(w.claim(), { outcome: 'ok', answer: { mock: MOCK } });
  return w;
}

async function listed(t: test.TestContext) {
  const w = await mocked(t);
  await w.call('POST', '/mock/parts', { part: 'timer', kept: true });
  await w.call('POST', '/promises', {});
  w.finishJob(w.claim(), { outcome: 'ok', answer: { promises: PROMISES } });
  return w;
}

interface Kind {
  name: string;
  code: WordCode;
  role: string;
  ready: (t: test.TestContext) => Promise<World>;
  /** Makes one change and returns its id. */
  change: (w: World) => Promise<string>;
  shown: (w: World) => Promise<unknown>;
}

const KINDS: Kind[] = [
  {
    name: 'a chosen look', code: 'looks_project_ready', role: 'looks', ready: world,
    change: (w) => w.changeOf('POST', '/looks/choose', { look: 1 }),
    shown: async (w) => (await w.call('GET', '/looks')).json.chosen,
  },
  {
    name: 'a choice on the mock', code: 'mock_project_ready', role: 'mock', ready: mocked,
    change: (w) => w.changeOf('POST', '/mock/parts', { part: 'timer', kept: false }),
    shown: async (w) => (await w.call('GET', '/mock')).json.added,
  },
  {
    name: 'a promise', code: 'promises_project_ready', role: 'promises', ready: listed,
    change: async (w) => {
      const [first] = (await w.call('GET', '/promises')).json.lines as PromiseLine[];
      return w.changeOf('PATCH', `/promises/lines/${first!.id}`, { text: 'You can write a recipe down.' });
    },
    shown: async (w) => (await w.call('GET', '/promises')).json.lines,
  },
];

function assertRefused(r: Reply, code: WordCode, params: WordParams = {}) {
  const w = words(code, params);
  assert.equal(r.status, 409, JSON.stringify(r.json));
  assert.deepEqual([r.json.code, r.json.tech, r.json.error], [code, w.tech, w.plain]);
}

/** The stored job as it is, and how long the undo log is. */
const stored = (w: World, role: string) => JSON.stringify([
  all(w.s.db, "SELECT * FROM jobs WHERE json_extract(payload,'$.role_name')=? ORDER BY rowid", role),
  one<{ n: number }>(w.s.db, 'SELECT count(*) AS n FROM changes').n,
]);

async function refusedAfterFinish(w: World, kind: Kind, changeId: string) {
  const before = stored(w, kind.role);
  assertRefused(await w.undo(changeId), kind.code);
  assert.equal(stored(w, kind.role), before);
}

for (const kind of KINDS) {
  test(`Undo of ${kind.name} is refused once the project is set up, and works when the finish is taken back`, async (t) => {
    const w = await kind.ready(t);
    const first = await kind.shown(w);
    const change = await kind.change(w);
    const changed = await kind.shown(w);
    const finished = await w.finishSetup();
    await refusedAfterFinish(w, kind, change);
    await w.undone(finished);
    await w.undone(change);
    assert.deepEqual(await kind.shown(w), first);
    assert.notDeepEqual(first, changed);
  });

  test(`putting ${kind.name} back after an Undo is refused the same way once the project is set up`, async (t) => {
    const w = await kind.ready(t);
    const change = await kind.change(w);
    const changed = await kind.shown(w);
    const back = await w.undone(change);
    const finished = await w.finishSetup();
    await refusedAfterFinish(w, kind, back);
    await w.undone(finished);
    await w.undone(back);
    assert.deepEqual(await kind.shown(w), changed);
  });

  test(`while the project is being set up, ${kind.name} is undone and put back`, async (t) => {
    const w = await kind.ready(t);
    const first = await kind.shown(w);
    const change = await kind.change(w);
    const changed = await kind.shown(w);
    const back = await w.undone(change);
    assert.deepEqual(await kind.shown(w), first);
    await w.undone(back);
    assert.deepEqual(await kind.shown(w), changed);
  });

  test(`after the draft is taken back, Undo of ${kind.name} says it changed since`, async (t) => {
    const w = await kind.ready(t);
    const change = await kind.change(w);
    await w.undone(w.addChange);
    assertRefused(await w.undo(change), 'undo_changed_since', { table: `start_${kind.role === 'looks' ? 'look' : kind.role === 'mock' ? 'mock' : 'promise'}` });
  });
}

for (const [kind, table] of [[KINDS[1]!, 'start_mock'], [KINDS[2]!, 'start_promise']] as const) {
  test(`after a newer ${kind.role} was asked for and the project set up, Undo of ${kind.name} says it changed since`, async (t) => {
    const w = await kind.ready(t);
    const change = await kind.change(w);
    await w.call('POST', `/${kind.role}`, {});
    await w.finishSetup();
    assertRefused(await w.undo(change), 'undo_changed_since', { table });
  });
}
