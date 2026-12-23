// Refusals about preferences, access tokens and unreadable requests speak the screens' words to a person,
// and keep the exact keys and values in the technical wording for a program.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PERSON_SCOPES } from '../server/auth.ts';
import { TOKEN_LEVELS } from '../shared/token-levels.ts';
import { PREFS_REFUSAL_CODES, TOKEN_REFUSAL_CODES, words } from '../shared/words.ts';

test('no plain sentence speaks of programming things or quotes a value a program sends', () => {
  for (const code of [...PREFS_REFUSAL_CODES, ...TOKEN_REFUSAL_CODES]) {
    const { plain } = words(code, { key: 'colour', levels: PERSON_SCOPES.join(', ') });
    assert.doesNotMatch(plain, /\b(JSON|objects?|body|scope|operate)\b|power level/i, code);
    assert.doesNotMatch(plain, /["'](simple|advanced|guided|all|read|full)["']/, code);
  }
});

test('token_bad_scope names each level as the screens do, and by value for a program', () => {
  for (const params of [{ levels: PERSON_SCOPES.join(', ') }, {}]) {
    const w = words('token_bad_scope', params);
    for (const level of TOKEN_LEVELS) {
      assert.ok(w.plain.includes(`"${level.title}"`), level.title);
      assert.match(w.tech, new RegExp(`\\b${level.value}\\b`));
    }
  }
});

test('the preferences refusals name the values a program sends in the technical wording', () => {
  for (const code of ['prefs_bad_body', 'prefs_unknown_key'] as const) {
    assert.match(words(code, { key: 'colour' }).tech, /mode \(simple, advanced\), setup \(guided, all\)/, code);
  }
  assert.match(words('prefs_bad_mode').tech, /mode .*simple, advanced/);
  assert.match(words('prefs_bad_setup').tech, /setup .*guided, all/);
});

test('an unknown preference longer than 40 characters is cut in both wordings', () => {
  const w = words('prefs_unknown_key', { key: 'k'.repeat(60) });
  for (const t of [w.tech, w.plain]) {
    assert.ok(t.includes(`"${'k'.repeat(40)}"`));
    assert.ok(!t.includes('k'.repeat(41)));
  }
});
