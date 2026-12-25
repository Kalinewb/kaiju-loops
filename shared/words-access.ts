// Wordings: access tokens and their levels, preferences, safety copies, sample data.
import { TOKEN_LEVELS, tokenLevelTitle } from './token-levels.ts';
import type { Template, WordParams } from './words-parts.ts';
import { text, count, plural } from './words-parts.ts';

/** The preference key a refusal names, cut to 40 characters so a long one cannot fill the screen. */
const prefKey = (p: WordParams): string => String(p.key ?? '').slice(0, 40);
const PREFS_HELP = 'Choose a mode ("Simple" or "Advanced"), how the setup is shown ("Guided" or "All settings"), or both. Nothing was changed.';
/** The keys and values a program sends, for the technical wording only. */
const PREFS_SEND = 'send mode (simple, advanced), setup (guided, all), or both';
/** The levels as the screens name them: '"a", "b" or "c"'. */
const LEVEL_TITLES = TOKEN_LEVELS.map((l) => `"${l.title}"`).join(', ').replace(/, (?=[^,]*$)/, ' or ');

const DAILY_FAILED = "Today's safety copy could not be made, so the copies from earlier days were kept. The disk may be full: ask whoever set up VibMngr to free some space.";
/** The system's own message, for the technical wording only: it may hold a path. */
const cause = (p: WordParams): string => (p.detail ? ` (${String(p.detail).slice(0, 300)})` : '');

/** The wait left on a lockout for the plain wording (minutes, rounded up): "1 minute", "4 minutes", or "a few minutes". */
const waitPlain = (p: WordParams): string => { const n = count(p.minutes); return n === undefined ? 'a few minutes' : plural(n, 'minute', 'minutes'); };
/** The same wait for the technical wording, left out when it is not known. */
const waitTech = (p: WordParams): string => (count(p.minutes) === undefined ? '' : ` for another ${count(p.minutes)} min`);

export const ACCESS_WORDS_1 = {
  prefs_bad_body: { tech: () => `prefs refused: the body is not a JSON object; ${PREFS_SEND}`, plain: () => PREFS_HELP },
  prefs_unknown_key: { tech: (p) => `prefs refused: unknown key "${prefKey(p)}"; ${PREFS_SEND}`, plain: (p) => `"${prefKey(p)}" is not a preference VibMngr keeps. ${PREFS_HELP}` },
  prefs_bad_mode: { tech: () => 'prefs refused: mode is not one of simple, advanced', plain: () => 'The mode must be "Simple" or "Advanced". Nothing was changed.' },
  prefs_bad_setup: { tech: () => 'prefs refused: setup is not one of guided, all', plain: () => 'The setup must be shown as "Guided" or "All settings". Nothing was changed.' },
} satisfies Record<string, Template>;

export const ACCESS_WORDS_2 = {
  // A login attempt where no password is stored (server/http/guard.ts). The login page knows this code.
  login_no_password: { tech: () => 'login refused: no password is stored yet; run set-password on the server (503)', plain: () => 'No password has been set yet. Choose one on the computer that runs VibMngr. The login page shows how.' },
  // The other refusals of the login and of changing the password (server/http/guard.ts). No text holds what was typed.
  login_needs_https: { tech: () => 'login refused: not HTTPS and not from a home network address (403)', plain: () => 'Login is only allowed over HTTPS when you are not on your home network. Open VibMngr at its https:// address, or connect from your home network, then log in again.' },
  login_wrong_password: { tech: () => 'login refused: wrong password; the try counts toward the lockout (401)', plain: () => 'Wrong password.' },
  // tech and plain: minutes (the wait left, rounded up).
  password_tries_locked: {
    tech: (p) => `login or password change refused: locked out after wrong passwords${waitTech(p)} (429)`,
    plain: (p) => `Too many wrong passwords. Try again in ${waitPlain(p)}.`,
  },
  password_current_wrong: { tech: () => 'password change refused: the current password is wrong; the try counts toward the lockout (401)', plain: () => 'Your current password is wrong.' },
  // tech and plain: min (the fewest characters allowed).
  password_too_short: {
    tech: (p) => `password change refused: the new password is missing or shorter than ${count(p.min) ?? 'the minimum'} characters (400)`,
    plain: (p) => (count(p.min) === undefined ? 'The new password is too short.' : `The new password must be at least ${count(p.min)} characters.`),
  },
  // The app's own, when the change of password gets no answer (web/src/lib/api.ts). tech: seconds.
  password_no_answer: {
    tech: (p) => `no answer to the password change within the time limit of ${count(p.seconds) ?? 'some'} seconds; the server may have processed the request`,
    plain: () => 'VibMngr did not answer in time. The new password may already be saved. Try again, and if your password now is refused, the new one is in use.',
  },
  // The app's own, when a read gets no answer (web/src/lib/api.ts). tech: seconds.
  read_no_answer: {
    tech: (p) => `no answer to the read within the time limit of ${count(p.seconds) ?? 'some'} seconds`,
    plain: () => 'VibMngr did not answer in time. Check your connection, then try again.',
  },
  // The token routes and a body that is not a JSON object.
  token_text_needed: { tech: () => 'token refused: "name" or "scope" was present but not a string (400)', plain: () => 'The token needs a name and a level, both written as text. Nothing was changed.' },
  token_level_low: {
    tech: (p) => `token refused: its level is ${text(p.scope, 'unknown')}, this call needs ${text(p.need, 'a higher one')} (403)`,
    plain: (p) => {
      const has = tokenLevelTitle(p.scope);
      const need = tokenLevelTitle(p.need);
      return `This token cannot do that.${has && need ? ` It is for "${has}", and this needs "${need}".` : ''} Make another token on the Account page, or do it in the app yourself. Nothing was changed.`;
    },
  },
  token_machine_only: { tech: () => "token refused: a machine's token was used outside the machine addresses (403)", plain: () => "This token belongs to a machine, so it can only be used for the machine's own jobs. Nothing was changed." },
  token_not_machine: { tech: () => "token refused: a person's token was used on a machine address (403)", plain: () => "This token cannot do that. This address is for machines that run jobs, and only a machine's own token can use it. Nothing was changed." },
  token_bad_scope: { tech: (p) => `token refused: "scope" was not one of ${text(p.levels, TOKEN_LEVELS.map((l) => l.value).join(', '))} (400); a machine token is made by the join flow`, plain: () => `That is not a level a token can have. Choose ${LEVEL_TITLES}. A machine's token is made by adding a machine.` },
  token_revoke_self: { tech: () => 'token revoke refused: a token cannot revoke the token making the request (409)', plain: () => 'This access token is the one in use right now, so it cannot remove itself. Remove it on the Account page.' },
  // Making a token (server/http/guard.ts): no name, and the four locks after wrong passwords. tech and plain: minutes.
  token_name_needed: { tech: () => 'token refused: "name" was missing, empty or only spaces (400)', plain: () => 'Give the token a name.' },
  token_lock_self: {
    tech: (p) => `token creation refused: this token is locked out after wrong passwords${waitTech(p)} (429)`,
    plain: (p) => `This token is locked out after wrong passwords, so it cannot create tokens. Try again in ${waitPlain(p)}.`,
  },
  token_lock_address: {
    tech: (p) => `token creation refused: this address is locked out after wrong passwords sent with several tokens${waitTech(p)} (429)`,
    plain: (p) => `Too many wrong passwords came from this address with several tokens, so no token here can create tokens for now. Try again in ${waitPlain(p)}, or create it in the app.`,
  },
  token_lock_token_login: {
    tech: (p) => `token creation refused: the login that made this token is locked out after wrong passwords${waitTech(p)} (429)`,
    plain: (p) => `The login that made this token is locked out after wrong passwords, so this token cannot create tokens. Try again in ${waitPlain(p)}.`,
  },
  token_lock_login: {
    tech: (p) => `token creation refused: this login is locked out after wrong passwords${waitTech(p)} (429)`,
    plain: (p) => `This login is locked out after wrong passwords, so it cannot create tokens. Try again in ${waitPlain(p)}.`,
  },
  json_not_object: { tech: () => 'request refused: the body was not valid JSON, or was JSON but not an object (400)', plain: () => 'What was sent could not be read. Try again from the app. Nothing was changed.' },
  // Safety copies: the copy made on request (server/app.ts, server/backup.ts) and the daily one (server/daily-copies.ts).
  backup_no_place: { tech: () => 'safety copy refused: the server was started with no copy folder given, so there is nowhere to write a copy (503)', plain: () => 'VibMngr was started without a place for safety copies, so no copy was made. Ask whoever set up VibMngr to start it the usual way.' },
  backup_not_copied: { tech: () => 'safety copy failed: the copy could not be written to the manual-copies folder; the unfinished file was removed and the cause is in the server log (500)', plain: () => 'VibMngr could not make a safety copy of its data. Ask whoever set up VibMngr to check the free disk space on the server, then try again.' },
  backup_daily_failed: { tech: (p) => `daily safety copy failed: the copy could not be written to the daily-copies folder; the unfinished file was removed, no earlier copy was deleted, and the cause is in the server log${cause(p)}`, plain: () => DAILY_FAILED },
  backup_daily_unreadable: { tech: (p) => `daily safety copies: the daily-copies folder could not be read, so its copies are not listed and no new one is made until it can; the cause is in the server log${cause(p)}`, plain: () => DAILY_FAILED },
  // ---------- putting a safety copy back (server/copy-back.ts) ----------
  copy_back_gone: { tech: () => 'restore refused: there is no such safety copy; no data changed (404)', plain: () => 'That safety copy is not there any more. Nothing was changed.' },
  copy_back_working: { tech: () => 'restore refused: a job is leased on a machine that is not a sample machine; no data changed (409)', plain: () => 'A computer is working on a task right now. Stop your loops on Loops, wait until they have finished, then put the copy back. Nothing was changed.' },
  copy_back_damaged: { tech: () => 'restore refused: the copy is not a database, fails PRAGMA quick_check, has no schema version or cannot be brought up to date; no data changed (409)', plain: () => 'This safety copy is damaged and cannot be used. Nothing was changed. Choose another one.' },
  copy_back_newer: { tech: () => 'restore refused: the copy has a newer schema version than this VibMngr knows; no data changed (409)', plain: () => 'This safety copy was made by a newer VibMngr than this one. Update VibMngr first. Nothing was changed.' },
  copy_back_failed: { tech: () => 'restore failed: the copy could not be put back and the transaction was rolled back; the cause is in the server log (500)', plain: () => 'The safety copy could not be put back, so everything is as it was. Ask whoever set up VibMngr to check the free disk space, then try again.' },
  copy_back_not_kept: { tech: () => 'restore refused: the safety copy of the present data could not be written to the manual-copies folder; no data changed and the cause is in the server log (500)', plain: () => 'The safety copy was not put back, because VibMngr could not first make a copy of how things are now. Nothing was changed. Ask whoever set up VibMngr to check the free disk space on the server, then try again.' },
  // tech: stopped.  plain: stopped (only whether any loop was stopped).
  copy_back_done: {
    tech: (p) => `safety copy put back; loops stopped: ${count(p.stopped) ?? 0}`,
    plain: (p) => `The safety copy was put back.${(count(p.stopped) ?? 0) > 0 ? ' Its loops are stopped: look at your tasks, then press Start on Loops.' : ''}`,
  },
  // The reason a loop carries afterwards.
  loop_stopped_copy: { tech: () => 'stopped: a safety copy was put back', plain: () => 'Stopped, because a safety copy was put back. Look at the tasks, then start it.' },
  // The line in a project's history afterwards. tech: copy, kept (file names, no folder), made (when the copy was made,
  // as '14 Sep 23:40', with the year after the month when it is another one; may be left out).  plain: made.
  history_copy_back: {
    tech: (p) => `safety copy ${text(p.copy, '(name unknown)')}${text(p.made, '') ? ` from ${text(p.made, '')}` : ''} put back; the data from just before was kept as ${text(p.kept, '(name unknown)')}`,
    plain: (p) => `${text(p.made, '') ? `The safety copy from ${text(p.made, '')} was put back, so what changed after that` : 'A safety copy was put back, so what changed after it was made'} is not here any more. The data from just before was kept as a safety copy, under Account.`,
  },
  // ---------- sample data (server/routes/sample.ts); tech: n (projects), count (tasks).  plain: the same numbers ----------
  sample_present: { tech: () => 'fill refused: the sample_data marker is already there (409)', plain: () => 'Sample data is already there, so nothing was added.' },
  sample_owner_only: { tech: () => 'sample data refused: the token is not a full token (403)', plain: () => 'Only you, or an access token for "Everything", can add or remove sample data. Nothing was changed.' },
  sample_filled: {
    tech: (p) => `sample data added: ${count(p.n) ?? '?'} projects, ${count(p.count) ?? '?'} tasks`,
    plain: (p) => (count(p.n) === undefined || count(p.count) === undefined ? 'Sample data was added.' : `Sample data was added: ${count(p.n)} projects and ${count(p.count)} tasks.`),
  },
  // Added to the reply of an answer (server/routes/questions.ts) on a sample project that stands still.
  sample_answer_ends: {
    tech: () => 'answer stored; the project is sample data with no machine that works on it, so no job follows',
    plain: () => 'This was an example question. No team works on this sample project, so nothing more happens.',
  },
} satisfies Record<string, Template>;

/** The four reasons the preferences route refuses a change. */
export const PREFS_REFUSAL_CODES = ['prefs_bad_body', 'prefs_unknown_key', 'prefs_bad_mode', 'prefs_bad_setup'] as const satisfies readonly (keyof typeof ACCESS_WORDS_1 | keyof typeof ACCESS_WORDS_2)[];
/** The refusals of the login and of changing the password, apart from a server with no password yet. */
export const LOGIN_REFUSAL_CODES = ['login_needs_https', 'login_wrong_password', 'password_tries_locked', 'password_current_wrong', 'password_too_short'] as const satisfies readonly (keyof typeof ACCESS_WORDS_1 | keyof typeof ACCESS_WORDS_2)[];
/** The refusals of the token routes and of a body that is not a JSON object. */
export const TOKEN_REFUSAL_CODES = ['token_text_needed', 'token_bad_scope', 'token_revoke_self', 'json_not_object'] as const satisfies readonly (keyof typeof ACCESS_WORDS_1 | keyof typeof ACCESS_WORDS_2)[];
/** The refusals of making a token: no name, and the four locks after wrong passwords. */
export const TOKEN_MAKING_REFUSAL_CODES = ['token_name_needed', 'token_lock_self', 'token_lock_address', 'token_lock_token_login', 'token_lock_login'] as const satisfies readonly (keyof typeof ACCESS_WORDS_1 | keyof typeof ACCESS_WORDS_2)[];
/** The three refusals of an access token that may not make a call (server/http/guard.ts). */
export const TOKEN_LEVEL_REFUSAL_CODES = ['token_level_low', 'token_machine_only', 'token_not_machine'] as const satisfies readonly (keyof typeof ACCESS_WORDS_1 | keyof typeof ACCESS_WORDS_2)[];
/** The two reasons a safety copy asked for is not made. */
export const BACKUP_REFUSAL_CODES = ['backup_no_place', 'backup_not_copied'] as const satisfies readonly (keyof typeof ACCESS_WORDS_1 | keyof typeof ACCESS_WORDS_2)[];
/** The reasons putting a safety copy back can refuse (server/copy-back.ts). */
export const COPY_BACK_REFUSAL_CODES = ['copy_back_gone', 'copy_back_working', 'copy_back_damaged', 'copy_back_newer', 'copy_back_failed', 'copy_back_not_kept'] as const satisfies readonly (keyof typeof ACCESS_WORDS_1 | keyof typeof ACCESS_WORDS_2)[];
