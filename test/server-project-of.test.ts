// The one project lookup the areas, rules, people, approvals and checks routes share.
import test from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../server/db.ts';
import { HttpError } from '../server/http/errors.ts';
import { projectOf } from '../server/routes/project-of.ts';
import { words } from '../shared/words.ts';
import { T0, joinMachine } from './helpers/engine.ts';

function setupDb() {
  const db = openDb(':memory:');
  const machineId = joinMachine(db).machine_id;
  const add = (id: string, key: string) => db.prepare('INSERT INTO projects (id, key, name, repo_url, machine_id, stage, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, key, key, null, machineId, 'development', T0);
  return { db, add };
}

test('a project\'s id resolves to its id', () => {
  const { db, add } = setupDb();
  add('p1', 'AAA');
  assert.equal(projectOf(db, 'p1'), 'p1');
});

test('a project\'s key resolves to its id', () => {
  const { db, add } = setupDb();
  add('p1', 'AAA');
  assert.equal(projectOf(db, 'AAA'), 'p1');
});

test('when one project\'s key equals another project\'s id, the id match wins', () => {
  const { db, add } = setupDb();
  add('p1', 'p2');
  add('p2', 'BBB');
  assert.equal(projectOf(db, 'p2'), 'p2');
  const { db: db2, add: add2 } = setupDb();
  add2('p2', 'BBB');
  add2('p1', 'p2');
  assert.equal(projectOf(db2, 'p2'), 'p2');
});

test('an unknown name is a 404 refusal with the plain wording', () => {
  const { db, add } = setupDb();
  add('p1', 'AAA');
  assert.throws(() => projectOf(db, 'nope'), (e: unknown) =>
    e instanceof HttpError && e.status === 404 && e.message === words('refusal_project_gone').plain);
});

test('a caller can name its own refusal code for an unknown name', () => {
  const { db } = setupDb();
  assert.throws(() => projectOf(db, 'nope', 'insights_project_gone'), (e: unknown) =>
    e instanceof HttpError && e.status === 404 && e.message === words('insights_project_gone').plain);
});
