import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultSetupView } from '../shared/api.ts';
import type { Me } from '../shared/api.ts';
import { setup } from './helpers/server.ts';

test('a new install is in simple mode with guided setup, for the one owner', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('GET', '/api/me');
  assert.equal(r.status, 200);
  const me: Me = r.json;
  assert.deepEqual(me, { user: { id: 'owner', name: 'Owner' }, mode: 'simple', setup: 'guided' });
});

test('GET /api/me needs a login', async (t) => {
  const s = setup(); t.after(s.close);
  assert.equal((await s.call('GET', '/api/me')).status, 401);
  assert.equal((await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' })).status, 401);
});

test('changing only the mode moves setup with it while the owner never chose a view', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const advanced = await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' });
  assert.deepEqual(advanced.json, { user: { id: 'owner', name: 'Owner' }, mode: 'advanced', setup: defaultSetupView('advanced') });
  assert.equal(advanced.json.setup, 'all');
  const back = await s.call('PATCH', '/api/me/prefs', { mode: 'simple' });
  assert.equal(back.json.setup, 'guided');
  assert.equal((await s.call('GET', '/api/me')).json.mode, 'simple');
});

test('once the owner chose a setup view, a mode change leaves it alone', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  assert.equal((await s.call('PATCH', '/api/me/prefs', { setup: 'all' })).json.setup, 'all');
  assert.equal((await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' })).json.setup, 'all');
  assert.equal((await s.call('PATCH', '/api/me/prefs', { mode: 'simple' })).json.setup, 'all');
  assert.equal((await s.call('PATCH', '/api/me/prefs', { setup: 'guided' })).json.setup, 'guided');
  assert.equal((await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' })).json.setup, 'guided');
});

test('both can be sent together, and the answer has the same shape as GET /api/me', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const patched = await s.call('PATCH', '/api/me/prefs', { mode: 'advanced', setup: 'guided' });
  assert.deepEqual(patched.json, (await s.call('GET', '/api/me')).json);
  assert.deepEqual(patched.json, { user: { id: 'owner', name: 'Owner' }, mode: 'advanced', setup: 'guided' });
});

test('preferences are stored in the prefs table for the one owner', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' });
  assert.deepEqual(s.db.prepare('SELECT user_id, key, value FROM prefs').all().map((r) => ({ ...r })), [{ user_id: 'owner', key: 'mode', value: 'advanced' }]);
});

test('an empty patch, or one that changes nothing, changes nothing and writes no log line', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const empty = await s.call('PATCH', '/api/me/prefs', {});
  assert.equal(empty.status, 200);
  assert.equal(empty.headers.get('x-change-id'), null);
  await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' });
  const same = await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' });
  assert.equal(same.headers.get('x-change-id'), null);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM changes').get()!.n, 1);
});

test('wrong preferences are refused in plain words and nothing is saved', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  for (const body of [{ mode: 'expert' }, { mode: 3 }, { setup: 'wizard' }, { colour: 'red' }, { mode: 'advanced', theme: 'dark' }, [], 'advanced']) {
    const r = await s.call('PATCH', '/api/me/prefs', body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(typeof r.json.error, 'string');
  }
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM prefs').get()!.n, 0);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM changes').get()!.n, 0);
  assert.equal((await s.call('GET', '/api/me')).json.mode, 'simple');
});

test('the appearance is not kept on the server', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  assert.equal((await s.call('PATCH', '/api/me/prefs', { appearance: 'dark' })).status, 400);
});

test('a change to the preferences tells the open screens, and the log line can undo it', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const seen: unknown[] = [];
  s.hub.subscribe((e) => seen.push(e.message));
  const r = await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' });
  assert.deepEqual(seen, [{ topic: 'prefs' }]);
  const id = r.headers.get('x-change-id')!;
  assert.ok(id);
  const line = s.db.prepare('SELECT actor, via, table_name, row_id FROM changes WHERE id=?').get(id) as Record<string, string>;
  assert.deepEqual({ ...line }, { actor: 'owner', via: 'login', table_name: 'prefs', row_id: 'owner' });
  // nothing sent, nothing said
  await s.call('PATCH', '/api/me/prefs', { mode: 'advanced' });
  assert.equal(seen.length, 1);
});

test('a token that changes the preferences is named in the log', async (t) => {
  const s = setup(); t.after(s.close);
  const token = await s.makeToken('operate', 'Phone');
  const r = await s.withToken(token, 'PATCH', '/api/me/prefs', { mode: 'advanced' });
  const line = s.db.prepare('SELECT actor, via FROM changes WHERE id=?').get(r.headers.get('x-change-id')!) as Record<string, string>;
  assert.deepEqual({ ...line }, { actor: 'token', via: 'Phone (operate token)' });
});
