// Undo can take an added AI provider away again: Undo of the adding, and Undo of the Undo of a removal. Both follow the
// rules of DELETE /api/providers/:id: not while people, open work or recorded work point at it, and its saved key goes too.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setup } from './helpers/server.ts';
import { undo } from '../server/changes.ts';
import { providerKey, saveProviderKey, SECRETS_FILE } from '../server/engine/keys.ts';
import { words } from '../shared/words.ts';

const ADDRESS = 'http://127.0.0.1:11434/v1';
const KEY = 'sk-test-not-a-real-key-undo';
const OTHER_KEY = 'sk-test-not-a-real-key-other';

async function world(t: TestContext) {
  const s = setup(); t.after(s.close);
  const logged: string[] = [];
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) t.mock.method(console, level, (...a: unknown[]) => { logged.push(a.map(String).join(' ')); });
  await s.login();
  const seen: unknown[] = [];
  const publish = s.hub.publish.bind(s.hub);
  s.hub.publish = (m) => { seen.push(m); return publish(m); };
  const answers: unknown[] = [];
  const send = async (method: string, at: string, body?: unknown) => {
    const r = await s.call(method, at, body);
    answers.push(r.json);
    return r;
  };
  const added = await send('POST', '/api/providers/connect', { name: 'Acme', base_url: ADDRESS });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const id = added.json.id as string;
  const undoLine = (changeId: string) => send('POST', `/api/undo/${changeId}`);
  /** Takes a line back, which has to work, and gives the new line. */
  const took = async (changeId: string) => {
    const r = await undoLine(changeId);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json.changeId as string;
  };
  const row = () => {
    const r = s.db.prepare('SELECT name, base_url, models FROM providers WHERE id=?').get(id);
    return r ? { ...r } : null;
  };
  const lines = () => s.db.prepare('SELECT * FROM changes ORDER BY rowid').all().map((r) => ({ ...r }));
  /** No answer, undo line or console line holds a key. */
  const noKeyShown = () => assert.equal(JSON.stringify([answers, lines(), logged]).includes('sk-test'), false);
  return { s, id, addedLine: added.json.changeId as string, added, seen, send, undo: undoLine, took, row, lines, noKeyShown };
}

type World = Awaited<ReturnType<typeof world>>;

/** The two lines whose Undo takes the provider's row away. Each gives the id of the line to take back. */
const WAYS: { what: string; line: (w: World) => Promise<string> }[] = [
  { what: 'Undo of the adding', line: async (w) => w.addedLine },
  {
    what: 'Undo of the Undo of a removal',
    line: async (w) => {
      const removed = await w.send('DELETE', `/api/providers/${w.id}`);
      assert.equal(removed.status, 200, JSON.stringify(removed.json));
      return w.took(removed.json.changeId);
    },
  },
];

/** Takes `line` back, which has to be refused, and checks that no row, undo line, key file or screen changed. */
async function changesNothing(w: World, line: string, status: number, code: string, params: Record<string, string | number> = {}) {
  const file = () => { try { return readFileSync(join(w.s.dir, SECRETS_FILE), 'utf8'); } catch { return null; } };
  const state = () => [w.row(), w.lines(), file(), w.seen.length];
  const before = state();
  const r = await w.undo(line);
  assert.equal(r.status, status, JSON.stringify(r.json));
  const wording = words(code, params);
  assert.deepEqual([r.json.code, r.json.error, r.json.tech], [code, wording.plain, wording.tech]);
  assert.deepEqual(state(), before);
}

function addProject(w: World) {
  w.s.db.prepare("INSERT INTO machines (id, name) VALUES ('m1','one')").run();
  w.s.db.prepare("INSERT INTO projects (id, key, name, machine_id, created_at) VALUES ('pr','K','Proj','m1',0)").run();
}

for (const way of WAYS) {
  for (const state of ['queued', 'leased']) {
    test(`${way.what} is refused while a ${state} job names the provider, and works once the job is done`, async (t) => {
      const w = await world(t);
      const line = await way.line(w);
      saveProviderKey(w.s.dir, w.id, KEY);
      addProject(w);
      w.s.db.prepare("INSERT INTO jobs (id, kind, project_id, payload, state, created_at) VALUES ('j1','role','pr',?,?,0)")
        .run(JSON.stringify({ provider_id: w.id }), state);
      await changesNothing(w, line, 409, 'provider_in_use', { name: 'Acme', count: 0 });
      assert.equal(providerKey(w.s.dir, w.id), KEY);
      w.s.db.prepare("UPDATE jobs SET state='done'").run();
      await w.took(line);
      assert.equal(w.row(), null);
      assert.equal(providerKey(w.s.dir, w.id), undefined);
      w.noKeyShown();
    });
  }

  test(`${way.what} is refused while a person uses the provider`, async (t) => {
    const w = await world(t);
    const line = await way.line(w);
    saveProviderKey(w.s.dir, w.id, KEY);
    addProject(w);
    w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('q1','pr','engineer','Ada',?)").run(w.id);
    await changesNothing(w, line, 409, 'provider_in_use', { name: 'Acme', count: 1 });
    w.noKeyShown();
  });

  for (const table of ['model_runs', 'attempts']) {
    test(`${way.what} is refused once work is recorded for the provider in ${table}`, async (t) => {
      const w = await world(t);
      const line = await way.line(w);
      saveProviderKey(w.s.dir, w.id, KEY);
      if (table === 'model_runs') {
        w.s.db.prepare("INSERT INTO model_runs (id, role, provider_id, started_at) VALUES ('r1','engineer',?,0)").run(w.id);
      } else {
        addProject(w);
        w.s.db.prepare("INSERT INTO tasks (id, project_id, seq, title, stage_since, created_at, updated_at) VALUES ('t1','pr',1,'One',0,0,0)").run();
        w.s.db.prepare("INSERT INTO attempts (id, task_id, n, provider_id, started_at) VALUES ('a1','t1',1,?,0)").run(w.id);
      }
      await changesNothing(w, line, 409, 'provider_has_history', { name: 'Acme' });
      w.noKeyShown();
    });
  }

  test(`${way.what} removes the saved key with the provider, keeps other keys, and redoing it brings no key back`, async (t) => {
    const w = await world(t);
    const line = await way.line(w);
    saveProviderKey(w.s.dir, w.id, KEY);
    saveProviderKey(w.s.dir, 'another', OTHER_KEY);
    const before = w.row();
    w.seen.length = 0;
    const next = await w.took(line);
    assert.equal(w.row(), null);
    assert.equal(providerKey(w.s.dir, w.id), undefined);
    assert.equal(providerKey(w.s.dir, 'another'), OTHER_KEY);
    assert.deepEqual(w.seen, [{ topic: 'loops' }]);
    await w.took(next);
    assert.deepEqual(w.row(), before);
    assert.equal(providerKey(w.s.dir, w.id), undefined);
    const listed = (await w.send('GET', '/api/providers')).json.providers.find((p: any) => p.id === w.id);
    assert.equal(listed.hasKey, false);
    assert.equal(JSON.stringify(w.lines()).includes(w.s.dir), false, 'the data folder is not recorded');
    w.noKeyShown();
  });

  test(`${way.what} changes nothing when the key file is damaged`, async (t) => {
    const w = await world(t);
    const line = await way.line(w);
    writeFileSync(join(w.s.dir, SECRETS_FILE), `{"providers": ${KEY}`);
    await changesNothing(w, line, 503, 'provider_keys_damaged');
    w.noKeyShown();
  });

  test(`${way.what} by a caller that gives no data folder works and leaves the key file alone`, async (t) => {
    const w = await world(t);
    const line = await way.line(w);
    saveProviderKey(w.s.dir, w.id, KEY);
    const file = readFileSync(join(w.s.dir, SECRETS_FILE), 'utf8');
    undo(w.s.db, line);
    assert.equal(w.row(), null);
    assert.equal(readFileSync(join(w.s.dir, SECRETS_FILE), 'utf8'), file);
    w.noKeyShown();
  });

  test(`${way.what} by an operate token is refused for its level before anything else is looked at`, async (t) => {
    const w = await world(t);
    const line = await way.line(w);
    addProject(w);
    w.s.db.prepare("INSERT INTO people (id, project_id, template, name, provider_id) VALUES ('q1','pr','engineer','Ada',?)").run(w.id);
    writeFileSync(join(w.s.dir, SECRETS_FILE), `{"providers": ${KEY}`);
    const operate = await w.s.makeToken('operate');
    const before = [w.row(), w.lines(), w.seen.length];
    const r = await w.s.withToken(operate, 'POST', `/api/undo/${line}`);
    assert.equal(r.status, 403, JSON.stringify(r.json));
    assert.deepEqual([r.json.code, r.json.needs_scope], ['undo_needs_full', 'full']);
    assert.deepEqual([w.row(), w.lines(), w.seen.length], before);
    assert.equal(readFileSync(join(w.s.dir, SECRETS_FILE), 'utf8'), `{"providers": ${KEY}`);
  });
}
