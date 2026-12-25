// The answer to another preset says who was added, who rests now, who works again and how many changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { seedPresets } from '../server/presets-seed.ts';
import { words } from '../shared/words.ts';
import { setup } from './helpers/server.ts';

type T = { after: (f: () => void) => void };
type Person = { id: string; name: string; template: string; working: boolean; count: number };

async function project(t: T, { finished = true } = {}) {
  const s = setup();
  t.after(() => s.close());
  seedPresets(s.db);
  await s.login();
  const made = await s.call('POST', '/api/projects', { name: 'Notch', repo_url: 'https://github.com/example/notch.git' });
  assert.equal(made.status, 201);
  const id = made.json.id as string;
  if (finished) assert.equal((await s.call('POST', `/api/projects/${id}/finish`)).status, 200);
  const people = async () => (await s.call('GET', `/api/projects/${id}/people`)).json.people as Person[];
  const person = async (template: string) => (await people()).find((p) => p.template === template)!;
  const change = async (body: Record<string, unknown>) => {
    const r = await s.call('PATCH', `/api/loops/${id}/settings`, body);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r;
  };
  const edit = async (personId: string, body: Record<string, unknown>) => assert.equal((await s.call('PATCH', `/api/people/${personId}`, body)).status, 200);
  const add = async (template: string, name: string) => {
    const r = await s.call('POST', `/api/projects/${id}/people`, { template, name, job_line: 'Help.' });
    assert.equal(r.status, 201, JSON.stringify(r.json));
  };
  const settings = async () => (await s.call('GET', `/api/loops/${id}/settings`)).json;
  return { s, id, people, person, change, edit, add, settings };
}

/** The names in one sentence of the plain note, or [] when it does not have the sentence. */
const said = (plain: string, lead: string): string[] => new RegExp(`${lead}: (.*?)\\.`).exec(plain)?.[1]!.split(', ') ?? [];

/** The lists as they follow from the people's rows before and after. */
function expected(was: Person[], now: Person[]) {
  const old = (p: Person) => was.find((x) => x.id === p.id);
  return {
    added: now.filter((p) => !old(p)),
    resting: now.filter((p) => old(p)?.working && !p.working),
    back: now.filter((p) => old(p) && !old(p)!.working && p.working),
    counts: now.filter((p) => old(p) && old(p)!.working === p.working && old(p)!.count !== p.count)
      .map((p) => ({ ...p, was: old(p)!.count })),
  };
}

test('to the maintenance team the note names who was added, rests and has another count; going back, who works again', async (t) => {
  const p = await project(t);
  const start = await p.people();
  const r = await p.change({ preset_id: 'maintenance-team' });
  const swapped = await p.people();
  const x = expected(start, swapped);
  assert.ok(x.added.length && x.resting.length && x.counts.length);
  assert.equal(r.json.note.code, 'loop_team_swapped');
  const names = (l: Person[]) => l.map((a) => a.name);
  const counted = x.counts.map((c) => `${c.name}, ${c.count} in place of ${c.was}`);
  const added = x.added.length > 4 ? `${names(x.added).slice(0, 4).join(', ')} and ${x.added.length - 4} more` : names(x.added).join(', ');
  assert.equal(r.json.note.plain,
    `Changed the preset. Added: ${added}. Resting now: ${names(x.resting).join(', ')}. How many changed: ${counted.join('; ')}.`);
  for (const a of [...x.added, ...x.resting, ...x.counts]) assert.ok(r.json.note.tech.includes(a.id), a.name);
  assert.equal((await p.settings()).note, undefined);

  const back = await p.change({ preset_id: 'product-team' });
  const returned = expected(swapped, await p.people());
  assert.ok(returned.back.length);
  assert.deepEqual(said(back.json.note.plain, 'Working again'), names(returned.back));
  assert.deepEqual(said(back.json.note.plain, 'Added'), []);
});

test('a renamed person is named by that name, and one the owner added and who was left alone is not named', async (t) => {
  const p = await project(t);
  await p.edit((await p.person('feature-designer')).id, { name: 'Robin' });
  await p.add('translator', 'Kim');
  const r = await p.change({ preset_id: 'maintenance-team' });
  assert.deepEqual(said(r.json.note.plain, 'Resting now'), ['Robin']);
  assert.doesNotMatch(r.json.note.plain, /Kim|Feature designer/);
});

test('no note for a project still being set up, the same preset, a preset without people or another setting', async (t) => {
  const setting = await project(t, { finished: false });
  assert.equal((await setting.change({ preset_id: 'maintenance-team' })).json.note, undefined);

  const p = await project(t);
  assert.equal((await p.change({ preset_id: 'product-team' })).json.note, undefined);
  assert.equal((await p.change({ engineers_max: 1 })).json.note, undefined);
  p.s.db.prepare("INSERT INTO presets (id, name, people) VALUES ('empty', 'Empty', '[]')").run();
  assert.equal((await p.change({ preset_id: 'empty' })).json.note, undefined);
});

test('a list of more than four names is cut and says how many more', async (t) => {
  const p = await project(t);
  const start = await p.people();
  const r = await p.change({ preset_id: 'audit-only' });
  const x = expected(start, await p.people());
  assert.ok(x.resting.length > 4);
  assert.ok(r.json.note.plain.includes(`Resting now: ${x.resting.slice(0, 4).map((a) => a.name).join(', ')} and ${x.resting.length - 4} more.`), r.json.note.plain);
});

test('one Undo takes back the setting and the people', async (t) => {
  const p = await project(t);
  const start = { people: await p.people(), settings: await p.settings() };
  const r = await p.change({ preset_id: 'maintenance-team' });
  assert.ok(r.json.note);
  assert.equal((await p.s.call('POST', `/api/undo/${r.headers.get('x-change-id')}`)).status, 200);
  assert.deepEqual({ people: await p.people(), settings: await p.settings() }, start);
});

test('the plain text stays short with the longest names, and says one sentence without any list', () => {
  const list = (n: number, ...more: number[]) => JSON.stringify(Array.from({ length: n }, (_, i) => [`id${i}`, `${'N'.repeat(300)}${i}`, ...more]));
  const long = words('loop_team_swapped', { added: list(9), resting: list(9), back: list(9), counts: list(9, 20, 19) }).plain;
  assert.ok(long.length < 400, `${long.length}`);
  for (const lead of ['Added', 'Resting now', 'Working again', 'How many changed']) assert.ok(long.includes(`${lead}: N`), lead);
  assert.match(long, /and 8 more/);
  assert.equal(words('loop_team_swapped', {}).plain, 'Changed the preset.');
});
