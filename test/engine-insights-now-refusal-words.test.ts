// The four refusals of the Insights and Now routes: a status, a code, a technical and a plain wording; nothing is written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { INSIGHTS_NOW_REFUSAL_CODES, words } from '../shared/words.ts';
import { one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const changes = (s: ReturnType<typeof setup>) => one<{ n: number }>(s.db, 'SELECT COUNT(*) AS n FROM changes').n;

function expectRefusal(r: { status: number; json: any }, status: number, code: (typeof INSIGHTS_NOW_REFUSAL_CODES)[number]) {
  const w = words(code);
  assert.equal(r.status, status);
  assert.equal(r.json.code, code);
  assert.equal(r.json.tech, w.tech);
  assert.equal(r.json.error, w.plain);
}

test('every Insights and Now refusal code has both wordings, and the plain one has no path in it', () => {
  for (const code of INSIGHTS_NOW_REFUSAL_CODES) {
    const w = words(code);
    assert.ok(w.tech && w.plain && w.tech !== w.plain, code);
    assert.ok(!/[A-Za-z]\/[A-Za-z]/.test(w.plain), code);
  }
});

test('the plain sentences are the ones people already read', () => {
  assert.equal(words('insights_bad_since').plain, 'VibMngr could not tell where to start counting. Choose a start again. If a program asked, it must send the start as a whole number of milliseconds, not later than now.');
  assert.equal(words('insights_project_gone').plain, 'This project is not in VibMngr any more. Choose another one.');
  assert.equal(words('insights_bad_zone').plain, 'VibMngr does not know that time zone, so it cannot tell where each day starts. Choose a time zone from the list.');
  assert.equal(words('now_bad_since').plain, 'VibMngr could not tell when your day began, so it cannot say what was merged today. Reload the page. If a program asked, it must send the start of the day as a whole number of milliseconds.');
});

test('the refusals over HTTP carry status, code, tech and plain, and write nothing', async (t) => {
  const s = setup(); t.after(s.close);
  await s.login();
  const before = changes(s);
  expectRefusal(await s.call('GET', '/api/insights?since=yesterday'), 400, 'insights_bad_since');
  expectRefusal(await s.call('GET', '/api/insights?project=nope'), 404, 'insights_project_gone');
  expectRefusal(await s.call('GET', '/api/insights?tz=Mars/Base'), 400, 'insights_bad_zone');
  expectRefusal(await s.call('GET', '/api/now?since=soon'), 400, 'now_bad_since');
  assert.equal(changes(s), before);
});

test('INSIGHTS_NOW_REFUSAL_CODES lists exactly the four codes', () => {
  assert.deepEqual([...INSIGHTS_NOW_REFUSAL_CODES], ['insights_bad_since', 'insights_project_gone', 'insights_bad_zone', 'now_bad_since']);
});
