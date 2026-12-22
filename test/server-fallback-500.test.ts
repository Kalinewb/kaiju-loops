import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { HttpError } from '../server/http/errors.ts';
import { setup } from './helpers/server.ts';

const FALLBACK = 'Something went wrong on the server. If it keeps happening, ask whoever set up VibMngr to check the server log.';

test('an unexpected server error shows only the fixed sentence, and the error goes to the log', async (t) => {
  const logged = mock.method(console, 'error', () => {});
  t.after(() => logged.mock.restore());
  const s = setup({ app: { copyNow: () => { throw new Error('boom /home/x/secret.db stack'); } } }); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/backups');
  assert.equal(r.status, 500);
  assert.deepEqual(r.json, { error: FALLBACK });
  const text = JSON.stringify(r.json);
  assert.ok(!text.includes('boom'));
  assert.ok(!text.includes('/home/x/secret.db'));
  assert.ok(!text.includes('    at '));
  assert.equal(logged.mock.callCount(), 1);
  assert.ok(logged.mock.calls[0].arguments[0] instanceof Error);
});

test('an HttpError still answers its own status and words; the fallback does not swallow it', async (t) => {
  const logged = mock.method(console, 'error', () => {});
  t.after(() => logged.mock.restore());
  const s = setup({ app: { copyNow: () => { throw new HttpError(409, 'There is no room for a copy right now.', { code: 'x_full' }); } } }); t.after(s.close);
  await s.login();
  const r = await s.call('POST', '/api/backups');
  assert.equal(r.status, 409);
  assert.equal(r.json.error, 'There is no room for a copy right now.');
  assert.equal(r.json.code, 'x_full');
  assert.notEqual(r.json.error, FALLBACK);
  assert.equal(logged.mock.callCount(), 0);
});
