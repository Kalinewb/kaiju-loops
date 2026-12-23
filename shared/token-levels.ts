// The three access levels a person can give a token, weakest first. The one place their names live: the Account page
// offers them and a refusal (shared/words.ts) calls them the same. What each may really do is decided by tokenMay()
// in server/auth.ts; test/token-level-words.test.ts holds these lines to it.
export const TOKEN_LEVELS = [
  { value: 'read', title: 'Look only', line: 'Looks at everything except access tokens and safety copies, and changes nothing.' },
  { value: 'operate', title: 'Do the work', line: "Does everything except access tokens, the password, safety copies, sample data, an AI provider's address or key, adding a machine, and changing or dropping what the plan says." },
  { value: 'full', title: 'Everything', line: 'Does everything you can do.' },
] as const;

/** The name of a level, or undefined for a value that is none of the three. */
export const tokenLevelTitle = (value: unknown): string | undefined => TOKEN_LEVELS.find((l) => l.value === value)?.title;
