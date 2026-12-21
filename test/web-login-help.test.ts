// The login help lists each way of installing with its own command (shared/passwordHelp.ts), not one hard-coded command.
import test from 'node:test';
import assert from 'node:assert/strict';
import { byText, createElement, find, mount } from './helpers/web-harness.ts';
import type { Node_ } from './helpers/web-harness.ts';
import { PASSWORD_ASK, PASSWORD_STEPS } from '../shared/passwordHelp.ts';

const { Login } = await import('../web/src/app/Login.tsx');

test('the forgot-password help shows every install\'s text and command, then the ask', async (t) => {
  const m = await mount(t, () => createElement(Login, { onDone: () => {} }), { me: null });
  const help = find(m.box, (n) => n.nodeName === 'DETAILS') as Node_;
  assert.ok(help, 'the help is a details block');
  const codes = (help.all() as Node_[]).filter((n) => n.nodeName === 'CODE').map((n) => n.textContent.trim());
  assert.deepEqual(codes, PASSWORD_STEPS.map((s) => s.command));
  for (const s of PASSWORD_STEPS) assert.ok(help.textContent.includes(s.when), s.when);
  assert.ok(help.textContent.includes(PASSWORD_ASK));
  assert.ok(codes.includes('vibmngr-set-password'));
  assert.ok(codes.length > 1, 'npm run set-password is not the only command');
  assert.ok(byText(help, 'summary', 'Forgot your password?'));
});
