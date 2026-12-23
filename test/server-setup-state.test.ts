// Whether a project is still being set up is asked in one place (server/engine/setup-state.ts), and no route keeps a copy.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { sameText } from '../server/engine/promises-job.ts';
import { refuseUndoAfterSetup, setupState, stillSettingUp } from '../server/engine/setup-state.ts';
import { words } from '../shared/words.ts';
import type { WordCode } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

const CODES: WordCode[] = ['start_talk_project_ready', 'looks_project_ready', 'mock_project_ready', 'promises_project_ready', 'confirm_project_ready'];

const refused = (status: number, code: WordCode) => (e: any) => {
  const w = words(code);
  assert.equal(e.status, status);
  assert.equal(e.message, w.plain);
  assert.equal(e.extra.code, code);
  assert.equal(e.extra.tech, w.tech);
  return true;
};

/** A project that is being set up, with one job; `finish` marks it as set up. */
async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const id = (await s.call('POST', '/api/projects', {})).json.id as string;
  s.db.prepare("INSERT INTO jobs (id, kind, project_id, payload, state, created_at) VALUES ('j1','role',?,'{}','done',0)").run(id);
  const finish = () => s.db.prepare("UPDATE projects SET setup_state='ready' WHERE id=?").run(id);
  return { db: s.db, id, finish };
}

test('setupState gives the stored state and refuses an unknown project', async (t) => {
  const { db, id, finish } = await world(t);
  assert.equal(setupState(db, id), 'setting_up');
  finish();
  assert.equal(setupState(db, id), 'ready');
  assert.throws(() => setupState(db, 'nobody'), refused(404, 'refusal_project_gone'));
});

test('stillSettingUp lets a project being set up through and refuses a finished one with the given code', async (t) => {
  const { db, id, finish } = await world(t);
  for (const code of CODES) stillSettingUp(db, id, code);
  finish();
  for (const code of CODES) assert.throws(() => stillSettingUp(db, id, code), refused(409, code));
});

test('refuseUndoAfterSetup does the same through a job, and refuses a job that is gone', async (t) => {
  const { db, finish } = await world(t);
  for (const code of CODES) {
    refuseUndoAfterSetup(db, 'j1', code);
    assert.throws(() => refuseUndoAfterSetup(db, 'nobody', code), refused(409, code));
  }
  finish();
  for (const code of CODES) assert.throws(() => refuseUndoAfterSetup(db, 'j1', code), refused(409, code));
});

test('no route defines its own setupState or stillSettingUp', () => {
  const dir = new URL('../server/routes', import.meta.url).pathname;
  const files = readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'));
  assert.ok(files.includes('project-confirm.ts'), 'the routes are read');
  const copies = files.filter((f) => /\b(?:function\s+|(?:const|let|var)\s+)(?:setupState|stillSettingUp)\b\s*[(=]/.test(readFileSync(join(dir, f), 'utf8')));
  assert.deepEqual(copies, []);
});

test('spaces between words and capitals make no difference to sameText', () => {
  assert.ok(sameText('You can add a recipe.', 'you  CAN add\ta Recipe.'));
  assert.ok(!sameText('You can add a recipe.', 'You can see a recipe.'));
});
