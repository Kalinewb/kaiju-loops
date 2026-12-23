// settle() waits for a load that only starts once an earlier one is on screen, and for the re-read after a save.
import { useEffect, useState } from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';

const { req } = await import('../web/src/lib/api.ts');
const { useResource } = await import('../web/src/lib/resource.ts');

/** Loads the first text when told to, and the second only because the first has arrived. */
function TwoLoads() {
  const [on, setOn] = useState(false);
  const [first, setFirst] = useState('');
  const [second, setSecond] = useState('');
  const load = (url: string, show: (text: string) => void) => { void fetch(url).then((r) => r.json()).then((body) => show(body.text)); };
  useEffect(() => { if (on) load('/api/first', setFirst); }, [on]);
  useEffect(() => { if (first) load('/api/second', setSecond); }, [first]);
  return createElement('div', null, createElement('button', { onClick: () => setOn(true) }, 'Load'), createElement('p', null, first), createElement('p', null, second));
}

test('one settle() waits for a load that follows another load', async (t) => {
  const m = await mount(t, () => createElement(TwoLoads));
  const later = (text: string) => () => new Promise<object>((done) => setTimeout(() => done({ text }), 100));
  m.net.on('GET /api/first', later('First answer.'));
  m.net.on('GET /api/second', later('Second answer.'));
  await press(byText(m.box, 'button', 'Load'));
  await m.settle();
  assert.ok(m.view().includes('First answer.'), m.view());
  assert.ok(m.view().includes('Second answer.'), m.view());
});

/** Shows a list from the server and saves to it. It only shows the new list because the app reads again after a save. */
function Saves() {
  const list = useResource<{ text: string }>('/api/list');
  return createElement('div', null, createElement('button', { onClick: () => void req('POST', '/list', {}) }, 'Save'), createElement('p', null, list.data?.text));
}

test('one settle() includes the re-read that follows after a save', async (t) => {
  const m = await mount(t, () => createElement(Saves));
  let text = 'Old list.';
  m.net.on('GET /api/list', () => ({ text }));
  m.net.on('POST /api/list', () => { text = 'New list.'; return {}; });
  await press(byText(m.box, 'button', 'Save'));
  await m.settle();
  assert.ok(m.view().includes('New list.'), m.view());
});
