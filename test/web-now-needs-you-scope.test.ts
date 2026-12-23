// Needs you on Now follows the project chosen in the top bar: the list and the day's line count that project's questions
// and those without a project, one line says how many wait elsewhere, and the server says each question's project.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import { Hono } from 'hono';
import { createElement, json, mount } from './helpers/web-harness.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { questionRoutes } from '../server/routes/questions.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import type { NowAnswer } from '../shared/now.ts';
import type { OpenQuestion } from '../shared/questions.ts';

const { NowScreen } = await import('../web/src/screens/now/NowScreen.tsx');
const { setScope, SCOPE_KEY } = await import('../web/src/lib/scope.ts');

const midnight = () => new Date().setHours(0, 0, 0, 0);
const none = { tech: 'none', plain: 'None.' };
const board: NowAnswer = {
  projects: 3, since: 0, cards: [], red: [], moves: [],
  figures: { atWork: 0, engineers: 0, idle: none, tests: { count: 0, cause: none }, slot: { count: 0, cause: none }, mergedToday: 0 },
};

const ask = (id: string, projectId: string | null | undefined): OpenQuestion => ({
  id, kind: 'question', project: projectId ?? null, ...(projectId === undefined ? {} : { projectId }), taskId: null,
  taskTitle: `Question ${id}`, blocks: null, body: { tech: id, plain: id }, choices: [], canDismiss: true,
});
// Two of project A (one for the chosen view to keep, one more), one of B, one of C, one with null and one with no project.
const all = [ask('a1', 'A'), ask('b1', 'B'), ask('c1', 'C'), ask('n1', null), ask('n2', undefined), ask('a2', 'A')];

async function now(t: TestContext, chosen: string | null, questions: OpenQuestion[] = all) {
  const router = createMemoryRouter([{ path: '*', element: createElement(NowScreen) }], { initialEntries: ['/now'] });
  let wrapped = false;
  const m = await mount(t, () => {
    // The project list and the questions must be there from the first read, or the choice falls back to 'all'.
    if (!wrapped) {
      wrapped = true;
      const inner = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: RequestInit) => {
        if (url === '/api/projects') return json(200, { projects: ['A', 'B', 'C', 'D'].map((id) => ({ id, values: { name: id } })) });
        if (url === '/api/questions') { await inner(url as never, init); return json(200, { questions }); }
        if (url.startsWith('/api/now?')) return json(200, board);
        return inner(url as never, init);
      }) as typeof fetch;
    }
    return createElement(RouterProvider, { router });
  }, chosen ? { saved: { [SCOPE_KEY]: chosen } } : {});
  await m.settle();
  const choose = async (id: string) => { await act(async () => setScope(id)); await m.settle(); };
  const reads = () => m.net.sent.filter((s) => s.path === '/api/questions').length;
  return { ...m, choose, reads };
}

/** The view lists exactly these questions, and the heading and the day's line count them. */
function shows(view: string, ids: string[]) {
  for (const q of all) assert.equal(view.includes(`Question ${q.id}`), ids.includes(q.id), `${q.id}: ${view}`);
  assert.ok(view.includes(`Needs you (${ids.length})`), view);
  const line = ids.length === 1 ? '1 thing waits for you' : `${ids.length} things wait for you`;
  assert.ok(view.includes(`Today: nothing has merged yet · ${line}`), view);
}

test('with a project chosen, the list and the day line count that project and the questions without one', async (t) => {
  const v = (await now(t, 'A')).view();
  shows(v, ['a1', 'a2', 'n1', 'n2']);
  assert.ok(v.includes('2 more things wait for you in other projects.'), v);
});

test('one hidden question is said in the singular', async (t) => {
  const v = (await now(t, 'A', all.filter((q) => q.id !== 'c1'))).view();
  assert.ok(v.includes('1 more thing waits for you in another project.'), v);
  assert.equal(v.includes('more things'), false);
});

test('with nothing hidden there is no line about other projects', async (t) => {
  const v = (await now(t, 'A', all.filter((q) => !['b1', 'c1'].includes(q.id)))).view();
  assert.ok(v.includes('Needs you (4)'), v);
  assert.equal(/in (another project|other projects)/.test(v), false, v);
});

test('the line stands under an empty list too', async (t) => {
  const v = (await now(t, 'D', [ask('a1', 'A'), ask('b1', 'B')])).view();
  assert.ok(v.includes('Needs you (0)'), v);
  assert.match(v, /Nothing needs you\.\s*2 more things wait for you in other projects\./);
  assert.ok(v.includes('nothing waits for you'), v);
});

test('with all projects chosen, everything shows and no line is drawn', async (t) => {
  const v = (await now(t, null)).view();
  shows(v, all.map((q) => q.id));
  assert.equal(/in (another project|other projects)/.test(v), false, v);
});

test('changing the project changes list, count and line together, without reading the questions again', async (t) => {
  const m = await now(t, null);
  const before = m.reads();
  await m.choose('B');
  shows(m.view(), ['b1', 'n1', 'n2']);
  assert.ok(m.view().includes('3 more things wait for you in other projects.'), m.view());
  await m.choose('C');
  shows(m.view(), ['c1', 'n1', 'n2']);
  assert.ok(m.view().includes('3 more things'), m.view());
  await m.choose('all');
  shows(m.view(), all.map((q) => q.id));
  assert.equal(/in (another project|other projects)/.test(m.view()), false);
  assert.equal(m.reads(), before);
});

test('GET /api/questions gives the project id, or null for a question without a project', async (t) => {
  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock());
  seedProject(s.db, joinMachine(s.db).machine_id);
  const app = new Hono<Env>();
  createGuard(app, { db: s.db, auth: s.auth });
  questionRoutes(app, ctx);
  const put = s.db.prepare("INSERT INTO questions (id, project_id, kind, choices, state, created_at) VALUES (?,?,'question','[]','open',?)");
  put.run('with', 'p1', 1);
  put.run('without', null, 2);
  const res = await app.request('http://localhost/api/questions', {
    headers: { authorization: `Bearer ${await s.makeToken('operate', 'Phone')}`, 'x-forwarded-for': '192.168.1.5' },
  }, { incoming: { socket: { remoteAddress: '192.168.1.5' } } });
  assert.equal(res.status, 200);
  const { questions } = await res.json() as { questions: OpenQuestion[] };
  assert.deepEqual(questions.map((q) => [q.id, q.projectId]), [['with', 'p1'], ['without', null]]);
});
