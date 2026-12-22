// GET /api/loops names each loop's preset and goal in the words the Loop page uses.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Auth } from '../server/auth.ts';
import { createApp } from '../server/app.ts';
import { openDb } from '../server/db.ts';
import { Hub } from '../server/stream.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };

test('a loop gives its preset name and its goal as the Loop page words it; no loop row gives no preset and no goal', async (t) => {
  const db = openDb(':memory:');
  t.after(() => db.close());
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const app = createApp({ db, auth, hub: new Hub(), trustProxy: true });
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, { method, headers: { ...headers, cookie }, body: body === undefined ? undefined : JSON.stringify(body) });
    return await res.json() as any;
  };
  db.prepare("INSERT INTO presets (id, name) VALUES ('pt', 'Product team')").run();
  const make = async (name: string) => (await call('POST', '/api/projects', { name, repo_url: 'https://github.com/example/x.git' })).id as string;
  const a = await make('Alpha'), b = await make('Beta'), c = await make('Gamma');
  db.prepare('INSERT OR IGNORE INTO loops (project_id) VALUES (?)').run(a);
  db.prepare("UPDATE loops SET preset_id='pt', goal='steady' WHERE project_id=?").run(a);
  db.prepare('INSERT OR IGNORE INTO loops (project_id) VALUES (?)').run(b);
  db.prepare("UPDATE loops SET goal='week' WHERE project_id=?").run(b);
  db.prepare('DELETE FROM loops WHERE project_id=?').run(c);
  const by = Object.fromEntries((await call('GET', '/api/loops')).loops.map((l: any) => [l.project_id, l]));
  assert.equal(by[a].preset, 'Product team');
  assert.equal(by[a].goal, 'Stay steady');
  assert.equal(by[b].preset, null);
  assert.equal(by[b].goal, 'Make the week last');
  assert.equal(by[c].preset, null);
  assert.equal('goal' in by[c], false);
});
