// Approvals choice: read, change, and Undo. A change is one undo line and one message to the screens.
import test from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers/server.ts';

async function server(t: { after: (f: () => void) => void }) {
  const s = setup(); t.after(s.close);
  await s.login();
  const seen: unknown[] = [];
  s.hub.subscribe((e) => seen.push(e.message));
  s.db.prepare("INSERT INTO projects (id, key, name, created_at) VALUES ('p1','N','Notch',1)").run();
  const get = async (p = 'p1') => (await s.call('GET', `/api/projects/${p}/approvals`)).json.approvals as string[];
  const patch = (body: unknown, p = 'p1') => s.call('PATCH', `/api/projects/${p}/approvals`, body);
  const stored = () => (s.db.prepare('SELECT approvals AS v FROM projects WHERE id=?').get('p1') as { v: string }).v;
  const undoLines = () => (s.db.prepare('SELECT count(*) AS n FROM changes').get() as { n: number }).n;
  return { ...s, seen, get, patch, stored, undoLines };
}

test('a new project answers high_risk, by id and by key', async (t) => {
  const s = await server(t);
  assert.deepEqual(await s.get('p1'), ['high_risk']);
  assert.deepEqual(await s.get('N'), ['high_risk']);
});

test('a list is stored in the fixed order, answers a changeId and publishes once', async (t) => {
  const s = await server(t);
  const r = await s.patch({ approvals: ['sensitive_area', 'every_change'] });
  assert.equal(r.status, 200);
  assert.ok(r.json.changeId);
  assert.deepEqual(r.json.approvals, ['every_change', 'sensitive_area']);
  assert.equal(s.stored(), '["every_change","sensitive_area"]');
  assert.deepEqual(s.seen, [{ topic: 'loops' }]);
});

test('an empty list turns approvals off', async (t) => {
  const s = await server(t);
  assert.equal((await s.patch({ approvals: [] })).status, 200);
  assert.equal(s.stored(), '[]');
  assert.deepEqual(await s.get(), []);
});

test('sending the stored list again writes nothing', async (t) => {
  const s = await server(t);
  const before = s.undoLines();
  const r = await s.patch({ approvals: ['high_risk'] });
  assert.equal(r.status, 200);
  assert.equal(r.json.changeId, null);
  assert.equal(s.undoLines(), before);
  assert.equal(s.seen.length, 0);
  assert.equal(r.headers?.get?.('X-Change-Id') ?? null, null);
});

test('what is not a list of known kinds is refused and nothing changes', async (t) => {
  const s = await server(t);
  for (const body of [{ approvals: 'yolo' }, { approvals: ['yolo'] }, { approvals: 'high_risk' }, {}, { approvals: ['high_risk', 3] }]) {
    const r = await s.patch(body);
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'approvals_bad_kinds');
  }
  assert.equal(s.stored(), '["high_risk"]');
  assert.equal(s.seen.length, 0);
});

test('an unknown project is gone', async (t) => {
  const s = await server(t);
  for (const r of [await s.call('GET', '/api/projects/nope/approvals'), await s.patch({ approvals: [] }, 'nope')]) {
    assert.equal(r.status, 404);
    assert.equal(r.json.code, 'refusal_project_gone');
  }
});

test('Undo puts the previous list back', async (t) => {
  const s = await server(t);
  const r = await s.patch({ approvals: [] });
  assert.equal((await s.call('POST', `/api/undo/${r.json.changeId}`)).status, 200);
  assert.equal(s.stored(), '["high_risk"]');
  assert.deepEqual(await s.get(), ['high_risk']);
});
