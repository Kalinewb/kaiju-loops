// A project's checks: read, change, Undo. A change is one undo line and one message to the screens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';
import { DEFAULT_CHECK_TIMEOUT_S, readCheckConfig } from '../server/engine/payload.ts';
import { words } from '../shared/words.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const seen: unknown[] = [];
  s.hub.subscribe((e) => seen.push(e.message));
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1)").run();
  const get = async (p = 'p1') => (await s.call('GET', `/api/projects/${p}/checks`)).json;
  const patch = (body: unknown, p = 'p1') => s.call('PATCH', `/api/projects/${p}/checks`, body);
  const stored = () => (s.db.prepare('SELECT check_config AS v FROM projects WHERE id=?').get('p1') as { v: string }).v;
  const setStored = (v: string) => s.db.prepare('UPDATE projects SET check_config=? WHERE id=?').run(v, 'p1');
  const undoLines = () => (s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n;
  return { ...s, seen, get, patch, stored, setStored, undoLines };
}

test('a fresh project has no checks and the default time', async (t) => {
  const s = await server(t);
  assert.deepEqual(await s.get(), { static: [], full: [], timeout_s: DEFAULT_CHECK_TIMEOUT_S });
  assert.deepEqual(await s.get('N'), { static: [], full: [], timeout_s: DEFAULT_CHECK_TIMEOUT_S });
});

test('full and timeout_s are stored, other keys kept, one undo line, header sent, a batch would run it', async (t) => {
  const s = await server(t);
  const affects = [{ paths: ['src/*'], cmd: 'npm run a', expect: 'exit0' }];
  s.setStored(JSON.stringify({ affects }));
  const r = await s.patch({ full: [{ cmd: '  npm test  ', expect: 'exit0' }], timeout_s: 900 });
  assert.equal(r.status, 200);
  assert.ok(r.json.changeId);
  assert.equal(r.headers.get('X-Change-Id'), r.json.changeId);
  assert.equal(s.undoLines(), 1);
  assert.deepEqual(s.seen, [{ topic: 'loops' }]);
  const kept = JSON.parse(s.stored());
  assert.deepEqual(kept.affects, affects);
  assert.equal(kept.timeout_s, 900);
  assert.deepEqual(readCheckConfig(s.stored()).full, [{ cmd: 'npm test', expect: 'exit0' }]);
  assert.deepEqual(r.json.full, [{ cmd: 'npm test', expect: 'exit0' }]);
  assert.equal((await s.get()).timeout_s, 900);
});

test('Undo puts the earlier check_config back', async (t) => {
  const s = await server(t);
  const before = s.stored();
  const r = await s.patch({ static: [{ cmd: 'npm run lint', expect: 'contains:ok' }] });
  assert.notEqual(s.stored(), before);
  assert.equal((await s.call('POST', `/api/undo/${r.json.changeId}`)).status, 200);
  assert.equal(s.stored(), before);
});

test('sending what is stored again changes nothing', async (t) => {
  const s = await server(t);
  const body = { full: [{ cmd: 'npm test', expect: 'exit0' }], timeout_s: 60 };
  await s.patch(body);
  const lines = s.undoLines(); const published = s.seen.length;
  const r = await s.patch(body);
  assert.equal(r.status, 200);
  assert.equal(r.json.changeId, null);
  assert.equal(r.headers.get('X-Change-Id'), null);
  assert.equal(s.undoLines(), lines);
  assert.equal(s.seen.length, published);
});

test('a bad body is refused in plain words and nothing is stored', async (t) => {
  const s = await server(t);
  const ok = { cmd: 'npm test', expect: 'exit0' };
  const bodies = [
    { full: [{ cmd: 'a\nb', expect: 'exit0' }] },
    { full: [{ cmd: 'a', expect: 'ok' }] },
    { full: [{ cmd: 'a', expect: 'contains:' }] },
    { full: [{ cmd: '   ', expect: 'exit0' }] },
    { static: Array.from({ length: 21 }, () => ok) },
    { timeout_s: 5 }, { timeout_s: 30.5 }, { timeout_s: 21601 }, { timeout_s: '60' },
    { speed: 1 }, { full: [ok], speed: 1 }, {},
  ];
  for (const body of bodies) {
    const r = await s.patch(body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.json.code, 'checks_bad');
    assert.equal(r.json.error, words('checks_bad').plain);
  }
  assert.equal(s.stored(), '{}');
  assert.equal(s.undoLines(), 0);
  assert.equal(s.seen.length, 0);
});

test('an unknown project is gone', async (t) => {
  const s = await server(t);
  for (const r of [await s.call('GET', '/api/projects/nope/checks'), await s.patch({ timeout_s: 60 }, 'nope')]) {
    assert.equal(r.status, 404);
    assert.equal(r.json.code, 'refusal_project_gone');
  }
});

test('the plain wording differs from the tech wording', () => {
  const w = words('checks_bad');
  assert.notEqual(w.plain, w.tech);
  assert.doesNotMatch(w.plain, /timeout_s|JSON|cmd|expect/);
});
