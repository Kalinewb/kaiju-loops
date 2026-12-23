// The Account page and the Idea and Feedback panels: a refusal and a failed read carry both wordings, the mode's own
// first. A refusal without a technical text is one sentence with no button.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { act, useState } from 'react';
import type { ReactElement } from 'react';
import { byText, choose, createElement, find, json, mount, press, props } from './helpers/web-harness.ts';
import type { Mounted, Node_ } from './helpers/web-harness.ts';
import type { Mode } from '../shared/api.ts';

const { AccountScreen } = await import('../web/src/screens/account/AccountScreen.tsx');
const { AccessTokens } = await import('../web/src/screens/account/AccessTokens.tsx');
const { SafetyCopies } = await import('../web/src/screens/account/SafetyCopies.tsx');
const { PasswordForm } = await import('../web/src/screens/account/PasswordForm.tsx');
const { IdeaPanel, NOT_BUILT } = await import('../web/src/app/IdeaPanel.tsx');
const { FeedbackPanel } = await import('../web/src/app/FeedbackPanel.tsx');
const { setMe } = await import('../web/src/lib/me.ts');
const { MemoryRouter } = await import('react-router-dom');

const PLAIN = 'That cannot be done right now.';
const TECH = 'store_busy: the database is locked by another write';
const MODES: Mode[] = ['simple', 'advanced'];
const TOKENS = [{ id: 't1', name: 'Helper', scope: 'read', created_at: 1_790_000_000_000, last_used: null }];
const SECRET = 'vmt_A_NEW_TOKEN_0123456789';
const COPIES = { daily: [], manual: [], last_error: null };
const CHOICES = { projects: [], tasks: [], last: null };

const all = (m: Mounted) => m.box.all() as Node_[];
const alerts = (m: Mounted) => all(m).filter((n) => n.attributes.role === 'alert');
const wording = (n: Node_) => find(n, (b) => b.nodeName === 'BUTTON' && /^(Show|Hide) /.test(b.textContent));
const other = (n: Node_) => find(n, (b) => 'data-other' in b.attributes);
const type = (n: Node_, value: string) => act(async () => { props(n).onChange({ target: { value }, currentTarget: { value } }); });
const labelled = (m: Mounted, label: string) => {
  const l = find(m.box, (n) => n.nodeName === 'LABEL' && n.textContent.trim() === label)!;
  return find(m.box, (n) => n.attributes.id === props(l).htmlFor)!;
};
const click = async (m: Mounted, label: string) => {
  await press(find(m.box, (n) => n.nodeName === 'BUTTON' && (n.attributes['aria-label'] === label || n.textContent.trim() === label)));
  await m.settle();
};
const submit = async (m: Mounted, form: (f: Node_) => boolean = () => true) => {
  await act(async () => { props(find(m.box, (n) => n.nodeName === 'FORM' && form(n))!).onSubmit({ preventDefault() {} }); });
  await m.settle();
};

async function screen(t: TestContext, mode: Mode, element: () => ReactElement, routes: Record<string, () => Response | object>) {
  let show: () => void = () => {};
  function Later() { const [on, set] = useState(false); show = () => set(true); return on ? element() : null; }
  const m = await mount(t, () => createElement(MemoryRouter, { children: createElement(Later) }));
  for (const [key, answer] of Object.entries(routes)) m.net.on(key, answer);
  await act(async () => { setMe({ user: { id: 'u1', name: 'Owner' }, mode, setup: 'guided' }); show(); });
  await m.settle();
  return m;
}

/** The mode's own wording first, the other after one press. `rest` is what else the box holds. */
async function both(box: Node_, mode: Mode, rest = '') {
  const [first, second] = mode === 'simple' ? [PLAIN, TECH] : [TECH, PLAIN];
  const label = mode === 'simple' ? 'Show technical detail' : 'Show plain wording';
  assert.equal(wording(box)?.textContent, label);
  assert.equal(box.textContent.replace(label, '').replace(rest, ''), first);
  await press(wording(box));
  assert.equal(other(box)?.textContent, second);
}

const tokenShown = (m: Mounted) => find(m.box, (n) => n.attributes['aria-label'] === 'Your new access token');

interface Case {
  name: string; element: () => ReactElement; reads: Record<string, () => object>; write: string;
  send: (m: Mounted) => Promise<void>;
  kept?: (m: Mounted) => void;
}

const CASES: Case[] = [
  {
    name: 'removing a token', element: () => createElement(AccessTokens), reads: { 'GET /api/tokens': () => TOKENS }, write: 'DELETE /api/tokens/t1',
    send: async (m) => {
      if (!find(m.box, (n) => n.attributes['aria-label'] === 'Remove Helper')) await click(m, 'Show access tokens');
      await click(m, 'Remove Helper');
    },
  },
  {
    name: 'making a token', element: () => createElement(AccessTokens), reads: { 'GET /api/tokens': () => TOKENS }, write: 'POST /api/tokens',
    send: async (m) => {
      if (!find(m.box, (n) => n.nodeName === 'FORM')) { await click(m, 'Show access tokens'); await type(labelled(m, 'Name'), 'Script'); }
      await submit(m);
    },
    kept: (m) => assert.equal(props(labelled(m, 'Name')).value, 'Script'),
  },
  {
    name: 'making a safety copy', element: () => createElement(SafetyCopies), reads: { 'GET /api/backups': () => COPIES }, write: 'POST /api/backups',
    send: (m) => click(m, 'Make a copy now'),
  },
  {
    name: 'logging out', element: () => createElement(AccountScreen), reads: { 'GET /api/backups': () => COPIES }, write: 'POST /api/auth/logout',
    send: async (m) => { await press(byText(m.box, 'button', 'Log out')); await m.settle(); },
  },
  {
    name: 'sending an idea', element: () => createElement(IdeaPanel, { onClose() {} }), reads: { 'GET /api/feedback/choices': () => CHOICES }, write: 'POST /api/ideas',
    send: async (m) => {
      const area = find(m.box, (n) => n.nodeName === 'TEXTAREA')!;
      if (!props(area).value) await type(area, 'Add a dark theme');
      await submit(m);
    },
    kept: (m) => assert.equal(props(find(m.box, (n) => n.nodeName === 'TEXTAREA')!).value, 'Add a dark theme'),
  },
  {
    name: 'sending feedback', element: () => createElement(FeedbackPanel, { onClose() {} }), reads: { 'GET /api/feedback/choices': () => CHOICES }, write: 'POST /api/feedback',
    send: async (m) => {
      const note = labelled(m, 'Say more (optional)');
      if (!props(note).value) {
        await choose(find(m.box, (n) => n.nodeName === 'INPUT' && props(n).value === 'good'));
        await type(note, 'Keep it fast');
      }
      await submit(m);
    },
    kept: (m) => assert.equal(props(labelled(m, 'Say more (optional)')).value, 'Keep it fast'),
  },
];

for (const c of CASES) {
  for (const mode of MODES) {
    test(`${c.name}, ${mode}: a refusal shows both wordings`, async (t) => {
      const m = await screen(t, mode, c.element, { ...c.reads, [c.write]: () => json(409, { error: PLAIN, tech: TECH }) });
      await c.send(m);
      assert.equal(alerts(m).length, 1);
      await both(alerts(m)[0]!, mode);
      c.kept?.(m);
    });

    test(`${c.name}, ${mode}: a refusal without a technical text is one sentence`, async (t) => {
      const m = await screen(t, mode, c.element, { ...c.reads, [c.write]: () => json(409, { error: PLAIN }) });
      await c.send(m);
      assert.equal(alerts(m).length, 1);
      assert.equal(alerts(m)[0]!.textContent, PLAIN);
      assert.equal(wording(alerts(m)[0]!), undefined);
    });
  }

  test(`${c.name}: a lost connection is one sentence with no button`, async (t) => {
    const m = await screen(t, 'simple', c.element, { ...c.reads, [c.write]: () => { throw new TypeError('fetch failed'); } });
    await c.send(m);
    assert.match(alerts(m)[0]!.textContent, /^Can't reach VibMngr right now\./);
    assert.equal(wording(alerts(m)[0]!), undefined);
  });
}

const READS = [
  { name: 'access tokens', element: () => createElement(AccessTokens), key: 'GET /api/tokens', open: (m: Mounted) => click(m, 'Show access tokens') },
  { name: 'safety copies', element: () => createElement(SafetyCopies), key: 'GET /api/backups', open: async () => {} },
];
for (const r of READS) {
  for (const mode of MODES) {
    test(`reading the ${r.name}, ${mode}: a failed read shows both wordings`, async (t) => {
      const m = await screen(t, mode, r.element, { [r.key]: () => json(500, { error: PLAIN, tech: TECH }) });
      await r.open(m);
      assert.equal(alerts(m).length, 1);
      await both(alerts(m)[0]!, mode, 'Try again');
    });

    test(`reading the ${r.name}, ${mode}: a failure without a technical text is one sentence`, async (t) => {
      const m = await screen(t, mode, r.element, { [r.key]: () => json(500, { error: PLAIN }) });
      await r.open(m);
      assert.equal(alerts(m)[0]!.textContent, `${PLAIN}Try again`);
      assert.equal(wording(alerts(m)[0]!), undefined);
    });
  }
}

for (const c of CASES.filter((x) => x.name === 'sending an idea' || x.name === 'sending feedback')) {
  for (const mode of MODES) {
    test(`${c.name}, ${mode}: a 404 stays one sentence`, async (t) => {
      const m = await screen(t, mode, c.element, { ...c.reads, [c.write]: () => json(404, { error: PLAIN, tech: TECH }) });
      await c.send(m);
      assert.equal(alerts(m)[0]!.textContent, NOT_BUILT);
      assert.equal(wording(alerts(m)[0]!), undefined);
    });
  }
}

const FIELDS = ['Your password now', 'New password', 'New password again'];
const TYPED = ['old-secret-1', 'new-secret-22', 'new-secret-22'];
async function password(t: TestContext, mode: Mode, status: number, body: object) {
  const m = await screen(t, mode, () => createElement(PasswordForm), { 'POST /api/auth/change-password': () => json(status, body) });
  for (const [i, label] of FIELDS.entries()) await type(labelled(m, label), TYPED[i]!);
  await submit(m);
  return m;
}

for (const [status, at] of [[401, 'Your password now'], [400, 'New password'], [500, null]] as const) {
  for (const mode of MODES) {
    for (const tech of [TECH, undefined]) {
      test(`password, ${mode}, ${status}${tech ? '' : ' without a technical text'}: said ${at ? `at "${at}"` : 'for the whole form'}`, async (t) => {
        const m = await password(t, mode, status, { error: PLAIN, tech });
        assert.equal(alerts(m).length, 1);
        const alert = alerts(m)[0]!;
        const described = FIELDS.filter((label) => alert.attributes.id && props(labelled(m, label))['aria-describedby'] === alert.attributes.id);
        assert.deepEqual(described, at ? [at] : []);
        assert.deepEqual(FIELDS.map((label) => props(labelled(m, label)).value), TYPED);
        if (tech) await both(alert, mode);
        else { assert.equal(alert.textContent, PLAIN); assert.equal(wording(alert), undefined); }
        for (const secret of TYPED) assert.ok(!alert.textContent.includes(secret));
      });
    }
  }
}

test('password: the form\'s own sentences stay one sentence', async (t) => {
  const m = await screen(t, 'advanced', () => createElement(PasswordForm), {});
  await submit(m);
  assert.deepEqual(alerts(m).map((n) => n.textContent), ['Type your password now.', 'Type a new password.', 'Type the new password again.']);
  assert.ok(alerts(m).every((n) => !wording(n)));
});

for (const mode of MODES) {
  test(`a new token stays shown after a refused removal, ${mode}, and is in no message`, async (t) => {
    const m = await screen(t, mode, () => createElement(AccessTokens), {
      'GET /api/tokens': () => TOKENS,
      'POST /api/tokens': () => ({ id: 't2', token: SECRET }),
      'DELETE /api/tokens/t1': () => json(409, { error: PLAIN, tech: TECH }),
    });
    await click(m, 'Show access tokens');
    await type(labelled(m, 'Name'), 'Script');
    await submit(m);
    await click(m, 'Remove Helper');
    assert.equal(props(tokenShown(m)!).value, SECRET);
    assert.equal(alerts(m).length, 1);
    await both(alerts(m)[0]!, mode);
    assert.ok(!alerts(m)[0]!.textContent.includes(SECRET));
  });
}
