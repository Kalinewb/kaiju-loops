// The install command in the reading of a project: what the reader keeps and refuses, what the prompt asks, that the
// checks route takes the same commands as before, and that a finished reading only suggests it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { claimWork } from '../server/engine/claim.ts';
import { finishWork } from '../server/engine/report.ts';
import { buildReadPrompt, readSetupSuggestions } from '../server/engine/roles/setup.ts';
import { words } from '../shared/words.ts';
import { joinMachine, one } from './helpers/engine.ts';
import { setup } from './helpers/server.ts';

const ANSWER = {
  tools: 'TypeScript with Node.', how_to_test: 'With the test script.', release: 'By hand.', activity: 'Worked on this week.',
  checks: [{ cmd: 'npm test', expect: 'exit0' }], stage: 'development', sensitive_areas: [],
};

test('a command is trimmed and returned', () => {
  const r = readSetupSuggestions({ ...ANSWER, install: '  npm ci \n' });
  assert.ok(r.ok);
  assert.equal(r.install, 'npm ci');
  const long = readSetupSuggestions({ ...ANSWER, install: 'x'.repeat(300) });
  assert.ok(long.ok);
});

test('an empty command and a missing one give an answer without the key', () => {
  for (const raw of [{ ...ANSWER, install: '' }, { ...ANSWER, install: '   ' }, ANSWER]) {
    const r = readSetupSuggestions(raw);
    assert.ok(r.ok);
    assert.equal('install' in r, false);
  }
});

test('any other value is refused with read_install, and nothing the model wrote is repeated', () => {
  for (const install of ['zebra ci\nrm x', 'z'.repeat(301), 'zebra\x07 ci', 4711, null, ['zebra']]) {
    const r = readSetupSuggestions({ ...ANSWER, install });
    assert.deepEqual(r, { ok: false, code: 'read_install', why: words('read_install').plain }, JSON.stringify(install));
  }
});

test('another missing or extra key is still refused', () => {
  const { stage: _stage, ...short } = ANSWER;
  for (const raw of [{ ...short, install: 'npm ci' }, { ...ANSWER, install: 'npm ci', more: 1 }, { ...ANSWER, more: 1 }]) {
    const r = readSetupSuggestions(raw);
    assert.equal(!r.ok && r.code, 'read_unreadable');
  }
});

test('the prompt asks for the install command', () => {
  assert.match(buildReadPrompt({ name: 'recipes' }), /installs exactly what the lock file names \(for example npm ci\) and leaves no changed or new file for git, or an empty text when nothing has to be installed/);
});

async function world(t: test.TestContext) {
  const s = setup(); t.after(s.close);
  await s.login();
  const added = await s.call('POST', '/api/projects', { repo_url: 'https://example.com/me/recipes.git' });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  const id = added.json.id as string;
  const config = () => one<{ check_config: string }>(s.db, 'SELECT check_config FROM projects WHERE id=?', id).check_config;
  return { s, id, config };
}

test('the checks route takes and refuses the same install commands', async (t) => {
  const { s, id } = await world(t);
  const patch = (install: unknown) => s.call('PATCH', `/api/projects/${id}/checks`, { install });
  for (const [sent, kept] of [['  npm ci  ', 'npm ci'], ['npm\tci\n', 'npm\tci'], ['x'.repeat(300), 'x'.repeat(300)], ['', undefined]] as const) {
    const r = await patch(sent);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(r.json.install, kept);
  }
  for (const bad of ['a\nb', 'a\x00b', 'a\x7fb', 'a\u2028b', 'x'.repeat(301), 4, null]) {
    const r = await patch(bad);
    assert.equal(r.status, 400, JSON.stringify(bad));
    assert.equal(r.json.code, 'install_bad');
  }
});

test('a finished reading shows the command and stores nothing in the project', async (t) => {
  const { s, id, config } = await world(t);
  const machine = joinMachine(s.db).machine_id;
  s.db.prepare("UPDATE machines SET state='ready', engineer_slots=3, test_slots=3 WHERE id=?").run(machine);
  s.db.prepare("INSERT INTO providers (id, kind, name, created_at) VALUES ('cli1','claude-code','Plan',0)").run();
  s.db.prepare("INSERT INTO machine_providers (machine_id, provider_id, ok) VALUES (?,'cli1',1)").run(machine);
  const before = config();
  assert.equal((await s.call('POST', `/api/projects/${id}/read`)).status, 200);
  const job = claimWork(s.app.engine, machine, { free_engineer_slots: 1, free_test_slots: 1 })!;
  finishWork(s.app.engine, machine, job.id, { result: { outcome: 'ok', answer: { ...ANSWER, install: ' npm ci ' } } });
  const view = (await s.call('GET', `/api/projects/${id}/read`)).json;
  assert.equal(view.state, 'done');
  assert.equal(view.found.install, 'npm ci');
  assert.equal(config(), before);
});
