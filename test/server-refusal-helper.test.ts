// One helper makes the refusal of a word code; the project routes use it for an unknown project.
import test from 'node:test';
import assert from 'node:assert/strict';
import { words } from '../shared/words.ts';
import { HttpError } from '../server/http/errors.ts';
import { refusal } from '../server/http/refusal.ts';
import { setup } from './helpers/server.ts';

test('refusal() carries the status, the plain wording, the code and the technical wording', () => {
  const e = refusal(404, 'refusal_project_gone');
  assert.ok(e instanceof HttpError);
  assert.equal(e.status, 404);
  assert.equal(e.message, words('refusal_project_gone').plain);
  assert.deepEqual(e.extra, { code: 'refusal_project_gone', tech: words('refusal_project_gone').tech });
});

test('an unknown project is refused with its code on the loops, loop settings and projects routes', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const w = words('refusal_project_gone');
  for (const [method, path] of [['POST', '/api/loops/nope/start'], ['GET', '/api/loops/nope/settings'], ['POST', '/api/projects/nope/finish']] as const) {
    const r = await s.call(method, path);
    assert.equal(r.status, 404, path);
    assert.equal(r.json.error, w.plain, path);
    assert.equal(r.json.code, 'refusal_project_gone', path);
    assert.equal(r.json.tech, w.tech, path);
  }
});
