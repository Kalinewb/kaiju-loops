// projectOf answers an unknown project with the status the caller names, 404 when it names none.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.ts';
import { HttpError } from '../server/http/errors.ts';
import { projectOf } from '../server/routes/project-of.ts';

const refused = (run: () => unknown) => {
  try { run(); } catch (e) { return e as HttpError; }
  return assert.fail('expected a refusal');
};

test('with status 400, an unknown project is refused with 400 and the given code', () => {
  const e = refused(() => projectOf(openDb(':memory:'), 'nope', 'feedback_project_gone', 400));
  assert.ok(e instanceof HttpError);
  assert.equal(e.status, 400);
  assert.equal((e.extra as { code: string }).code, 'feedback_project_gone');
});

test('with no status, an unknown project is still refused with 404', () => {
  const e = refused(() => projectOf(openDb(':memory:'), 'nope', 'feedback_project_gone'));
  assert.equal(e.status, 404);
  assert.equal(refused(() => projectOf(openDb(':memory:'), 'nope')).status, 404);
});
