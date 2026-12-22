// Shared fixture for the Loop-page tests: mounts the Loop screen with its GET answers and exports the small helpers.
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import { createElement, find, mount, press, props } from './web-harness.ts';
import type { Node_ } from './web-harness.ts';

const { LoopScreen } = await import('../../web/src/screens/loop/LoopScreen.tsx');
const { ToastHost } = await import('../../web/src/components/Toast.tsx');
const { setMe } = await import('../../web/src/lib/me.ts');

export const AREAS = [
  { id: 'a1', name: 'login and tokens', globs: ['src/auth/**', 'src/tokens.ts'] },
  { id: 'a2', name: 'database changes', globs: ['db/**'] },
];
export const URL = '/api/projects/p1/areas';

export async function loop(t: TestContext, areas: typeof AREAS = AREAS, mode: 'simple' | 'advanced' = 'simple') {
  let show: (on: boolean) => void = () => {};
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const router = createMemoryRouter([{ path: '/projects/:project/loop', element: createElement(Fragment, null, createElement(LoopScreen), createElement(ToastHost)) }], { initialEntries: ['/projects/p1/loop'] });
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/projects/p1/rules', () => ({ rules: [] }));
  m.net.on('GET /api/projects/p1/people', () => ({ people: [], choices: { providers: [] } }));
  m.net.on(`GET ${URL}`, () => ({ areas }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode, setup: 'guided' }); show(true); });
  await m.settle();
  return m;
}
export type M = Awaited<ReturnType<typeof loop>>;
export const button = (m: M, label: string) => find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label))!;
export const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
export const posts = (m: M) => m.net.sent.filter((s) => s.method !== 'GET');
export const fillForm = async (m: M, name: string, files: string) => {
  await press(button(m, 'Add an area'));
  const form = find(m.box, (n) => n.nodeName === 'FORM' && n.attributes['aria-label'] === 'Add an area')!;
  await type(find(form, (n) => n.nodeName === 'INPUT')!, name);
  await type(find(form, (n) => n.nodeName === 'TEXTAREA')!, files);
};
