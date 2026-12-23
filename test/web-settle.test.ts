// settle() waits for a load that only starts once an earlier one is on screen.
import { useEffect, useState } from 'react';
import test from 'node:test';
import assert from 'node:assert/strict';
import { byText, createElement, mount, press } from './helpers/web-harness.ts';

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
