// A sentence that sends the reader to another page uses the name that page has on the screen (UX: Mental Model). The
// names are read from the drawn screens, so renaming a page fails here until the sentences follow.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Fragment, act, useState } from 'react';
import { RouterProvider, createMemoryRouter } from 'react-router-dom';
import type { TestContext } from 'node:test';
import ts from 'typescript';
import { words } from '../shared/words.ts';
import { notRun } from '../shared/words-parts.ts';
import { createElement, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';

const { AppRoutes } = await import('../web/src/app/router.tsx');
const { setMe } = await import('../web/src/lib/me.ts');

async function draw(t: TestContext, at: string) {
  let show: (on: boolean) => void = () => {};
  const router = createMemoryRouter([{ path: '*', element: createElement(Fragment, null, createElement(AppRoutes)) }], { initialEntries: [at] });
  function Later() { const [on, set] = useState(false); show = set; return on ? createElement(RouterProvider, { router }) : null; }
  const m = await mount(t, () => createElement(Later));
  m.net.on('GET /api/loops', () => ({ loops: [{ project_id: 'p1', name: 'App', setup_state: 'ready', machine: null }] }));
  m.net.on('GET /api/projects/p1/loops', () => ({ loops: [] }));
  m.net.on('GET /api/machines', () => ({ machines: [] }));
  await act(async () => { setMe({ user: { id: 'u', name: 'O' }, mode: 'simple', setup: 'all' }); show(true); });
  await m.settle();
  return m.box.all() as Node_[];
}

/** The title the project's page gives the link to one of its pages. */
function linkTitle(drawn: Node_[], page: 'team' | 'checks' | 'settings'): string {
  const link = drawn.find((n) => n.nodeName === 'A' && n.attributes.href === `/loop/p1/${page}`);
  assert.ok(link, `the project's page links to ${page}`);
  return (link.childNodes[0] as Node_).textContent;
}

test('each sentence names the page by the title it has on the screen', async (t) => {
  const project = await draw(t, '/loop/p1');
  const team = linkTitle(project, 'team');
  const checks = linkTitle(project, 'checks');
  const settings = linkTitle(project, 'settings');
  const machines = (await draw(t, '/loops/machines')).find((n) => n.nodeName === 'H1')!.textContent;

  const tested = `under "How it is tested" on the ${checks} page`;
  const sentences: [string, string | undefined, string][] = [
    ['too_long', notRun('too_long'), tested],
    ['packages', notRun('packages'), tested],
    ['suite_no_command', words('suite_no_command', { project: 'App' }).plain, `on the ${checks} page under "How it is tested"`],
    ['found_areas_full', words('found_areas_full').plain, `under Sensitive areas on the ${checks} page.`],
    ['provider_in_use', words('provider_in_use', { name: 'Acme', count: 2 }).plain, `on the project's ${team} page first.`],
    ['project_sample_machine', words('project_sample_machine').plain, `on the ${machines} page.`],
    ['runner_token_refused', words('runner_token_refused').plain, `then ${machines}, press "Add a machine"`],
  ];
  for (const [code, said, names] of sentences) assert.ok(said?.includes(names), `${code} should say ${names}: ${said}`);

  // The two sentences of the screen that shows what was read in the code.
  const read = drawnTexts('web/src/screens/setup/ReadProject.tsx').join('\n');
  assert.ok(read.includes(`on the project's ${settings} page.`), 'the team and the goal');
  assert.ok(read.includes(`under "Sensitive areas" on the ${checks} page.`), 'the sensitive areas');
});

/** Every piece of text written in a file, as a reader gets it: comments are not part of it. */
function drawnTexts(file: string): string[] {
  const found: string[] = [];
  const walk = (node: ts.Node) => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) found.push(node.text);
    if (ts.isJsxText(node)) found.push(node.text.replaceAll('&apos;', "'").replace(/\s+/g, ' '));
    ts.forEachChild(node, walk);
  };
  walk(ts.createSourceFile(file, readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true));
  return found;
}

test('nothing a person reads sends them to the Loop page', () => {
  const root = new URL('../', import.meta.url);
  const files = [
    ...readdirSync(new URL('shared/', root)).filter((f) => /^words.*\.ts$/.test(f)).map((f) => `shared/${f}`),
    ...readdirSync(new URL('web/src/screens/', root), { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f)).map((f) => `web/src/screens/${f}`),
  ];
  assert.ok(files.includes('shared/words.ts') && files.includes('web/src/screens/setup/ReadProject.tsx'));
  const wrong = files.flatMap((f) => drawnTexts(f).filter((s) => /on the Loop page/i.test(s)).map((s) => `${f}: ${s}`));
  assert.deepEqual(wrong, []);
});
