// Each preset card on the Loop page says what the team does and who is in it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import { loopSettingsRoutes } from '../server/routes/loop-settings.ts';
import { Auth } from '../server/auth.ts';
import { openDb } from '../server/db.ts';
import { seedPresets } from '../server/presets-seed.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { presetPeopleLine } from '../shared/presets.ts';
import { clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';
import { PASSWORD } from './helpers/server.ts';

const headers = { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', 'x-forwarded-proto': 'http' };

async function options() {
  const db = openDb(':memory:');
  const auth = new Auth(db);
  auth.setPassword(PASSWORD);
  const app = new Hono<Env>();
  createGuard(app, { db, auth, trustProxy: true });
  loopSettingsRoutes(app, makeCtx(db, clock()));
  seedProject(db, joinMachine(db).machine_id);
  seedPresets(db);
  const ins = db.prepare('INSERT INTO presets (id, name, line, people) VALUES (?, ?, ?, ?)');
  ins.run('mine', 'Mine', 'Mine only.', '[]');
  db.exec('PRAGMA ignore_check_constraints = ON'); // a stored value the table would refuse today must still not crash the page
  ins.run('broken', 'Broken', 'Still shows.', 'nope');
  const login = await app.request('/api/auth/login', { method: 'POST', headers, body: JSON.stringify({ password: PASSWORD }) });
  const cookie = login.headers.get('set-cookie')!.split(';')[0];
  const res = await app.request('/api/loops/p1/settings', { headers: { ...headers, cookie } });
  const json = await res.json() as any;
  db.close();
  return { status: res.status, list: json.choices.presets as { value: string; help?: string }[] };
}

test('cards carry the line and the people', async () => {
  const { status, list } = await options();
  assert.equal(status, 200);
  const help = (id: string) => list.find((p) => p.value === id)?.help;
  assert.equal(help('prototype-crew'), 'Get something working. No review, light tests. People: Product manager, 2 engineers.');
  assert.equal(help('mine'), 'Mine only.');
  assert.equal(help('broken'), 'Still shows.');
});

test('presetPeopleLine skips unknown team members', () => {
  assert.equal(presetPeopleLine([{ template: 'engineer', count: 3 }, { template: 'nobody', count: 1 }]), '3 engineers');
  assert.equal(presetPeopleLine([{ template: 'engineer', count: 0 }]), '');
  assert.equal(presetPeopleLine([]), '');
});
