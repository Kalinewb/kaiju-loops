// One helper (`refusal()` in server/http/refusal.ts) makes every hand-built refusal; no file under server/ builds its own.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Hono } from 'hono';
import { openDb } from '../server/db.ts';
import { undo } from '../server/changes.ts';
import { createGuard } from '../server/http/guard.ts';
import type { Env } from '../server/http/guard.ts';
import { questionRoutes } from '../server/routes/questions.ts';
import { words } from '../shared/words.ts';
import type { WordCode } from '../shared/words.ts';
import { setup } from './helpers/server.ts';
import { clock, joinMachine, makeCtx, seedProject } from './helpers/engine.ts';

/** Files allowed to build an HttpError from words() themselves, each with its reason. */
const EXCEPTIONS: Record<string, string> = {
  'server/http/refusal.ts': 'it is the helper',
  'server/engine/report.ts': 'its helper adds extra fields to the refusal',
  'server/http/errors.ts': 'refusal.ts imports it, so it cannot import refusal.ts',
};

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []);
}

test('no file under server/ builds a refusal by hand, except the three that must', () => {
  const hits: string[] = [];
  for (const file of tsFiles('server')) {
    if (EXCEPTIONS[file]) continue;
    readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
      if (line.includes('new HttpError(') && /tech:\s*(w\.tech|words\()/.test(line)) hits.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(hits, [], `use refusal() from server/http/refusal.ts:\n${hits.join('\n')}`);
});

function same(r: { status: number; error: string; code: string; tech: string }, status: number, code: WordCode, params = {}) {
  const w = words(code, params);
  assert.equal(r.status, status);
  assert.equal(r.error, w.plain);
  assert.equal(r.code, code);
  assert.equal(r.tech, w.tech);
}

test('undoing an unknown change still answers 404 undo_not_found', () => {
  const db = openDb(':memory:');
  assert.throws(() => undo(db, 'no-such-change', { actor: 'owner', via: 'login' }), (e: any) => {
    same({ status: e.status, error: e.message, code: e.extra.code, tech: e.extra.tech }, 404, 'undo_not_found');
    return true;
  });
});

test('a bad mode still answers 400 prefs_bad_mode', async (t: TestContext) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const r = await s.call('PATCH', '/api/me/prefs', { mode: 'expert' });
  same({ status: r.status, error: r.json.error, code: r.json.code, tech: r.json.tech }, 400, 'prefs_bad_mode');
});

test('an unknown question still answers 404 question_not_there', async (t: TestContext) => {
  const s = setup(); t.after(s.close);
  const ctx = makeCtx(s.db, clock());
  seedProject(s.db, joinMachine(s.db).machine_id);
  const app = new Hono<Env>();
  createGuard(app, { db: s.db, auth: s.auth });
  questionRoutes(app, ctx);
  const token = await s.makeToken('operate', 'Phone');
  const res = await app.request('http://localhost/api/questions/nope/dismiss', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.168.1.5', authorization: `Bearer ${token}` },
    body: '{}',
  }, { incoming: { socket: { remoteAddress: '192.168.1.5' } } });
  const j = await res.json() as any;
  same({ status: res.status, error: j.error, code: j.code, tech: j.tech }, 404, 'question_not_there');
});
