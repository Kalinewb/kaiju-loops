// Usage: node server/cli.ts set-password   (prompts; in a terminal, typing is not shown)   |   VIBMNGR_NEW_PASSWORD=... node server/cli.ts set-password
//        node server/cli.ts sample   (fills the sample data)   |   sample --remove   |   sample --status
//        node server/cli.ts help   (or --help, -h, or nothing: lists the commands, each with what it does)
//        node server/cli.ts sample --help   (or sample -h, sample help: the same list)
// Any other command, and any word after set-password, is refused with exit code 1, before the data is opened.
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { openDataOrStop, isBusy, details, BUSY_WORDS } from './db.ts';
import { Auth, MIN_PASSWORD, PasswordTooShortError } from './auth.ts';
import { fillSampleData, recordSampleChoice, removeSampleData, sampleCounts, sampleIsPresent } from './engine/sample.ts';
import { readSampleMarker } from './engine/sample-projects.ts';

const COMMANDS = [
  'Commands:',
  '  node server/cli.ts set-password      Chooses a new password and signs out every login.',
  '  node server/cli.ts sample            Adds the sample data.',
  '  node server/cli.ts sample --remove   Removes the sample data.',
  '  node server/cli.ts sample --status   Says whether sample data is there.',
].join('\n');

const [command, ...options] = process.argv.slice(2);
const asksForHelp = (word: string | undefined): boolean => word === 'help' || word === '--help' || word === '-h';
// Both of these end before the data is opened, which would create it or upgrade it.
// Not after set-password: a word there could be the new password, so it is refused below.
if (command === undefined || asksForHelp(command) || (command === 'sample' && options.length === 1 && asksForHelp(options[0]))) {
  console.log(COMMANDS);
  process.exit(0);
}
if (command !== 'set-password' && command !== 'sample') {
  // What was typed is not repeated: it could be a password.
  console.error(`That is not a command, so nothing was changed.\n${COMMANDS}`);
  process.exit(1);
}
if (command === 'set-password' && options.length > 0) {
  // Not repeated either: the word after set-password is likely to be the new password.
  console.error(`Nothing can be typed after set-password, so nothing was changed. Run set-password on its own, and it then asks for the password.\n${COMMANDS}`);
  process.exit(1);
}
/** What `sample` is asked to do. Anything it does not know is refused, so that a mistyped --remove never fills. */
const action = command !== 'sample' ? undefined
  : options.length === 0 ? 'fill'
  : options.length === 1 && options[0] === '--remove' ? 'remove'
  : options.length === 1 && options[0] === '--status' ? 'status'
  : 'unknown';
if (action === 'unknown') {
  console.error(`That is not something "sample" can do, so nothing was changed.\n${COMMANDS}`);
  process.exit(1);
}
/** How to say that the command did nothing. */
const STOPPED = action === 'fill' ? 'No sample data was added' : action === 'remove' ? 'No sample data was removed'
  : action === 'status' ? 'Could not look for sample data' : 'No password was saved';
/** For set-password, when it saved nothing and can simply be run again. */
const NOT_SAVED = `${STOPPED}. To choose one, run this command again.`;

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Keeps a copy in data/pre-update-copies/ first when this code has not opened the data before.
const db = openDataOrStop(resolve(process.env.VIBMNGR_DATA ?? join(root, 'data')), STOPPED, 'run this command again');
const auth = new Auth(db);

/** Asks for the new password. In a terminal, nothing you type is shown. */
async function askPassword(): Promise<string> {
  const ask = `New password (at least ${MIN_PASSWORD} characters`;
  if (!process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    // When input ends with no line, question() never settles: an empty answer then, so setPassword says what is wrong.
    const ended = new Promise<string>((done) => rl.once('close', () => done('')));
    const typed = await Promise.race([rl.question(`${ask}): `), ended]);
    rl.close();
    return typed;
  }
  // "terminal" with no output: the terminal stops showing what is typed, and nothing is written back.
  // This comes before the prompt, so that nothing typed after the prompt appears can show.
  const rl = createInterface({ input: process.stdin, terminal: true });
  process.stdout.write(`${ask}; nothing shows while you type): `);
  try {
    return await rl.question('');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ABORT_ERR') throw e; // anything but Ctrl+C or Ctrl+D
    rl.close();
    console.error(`\n${NOT_SAVED}`);
    process.exit(130);
  } finally {
    rl.close(); // puts the terminal back to normal
    process.stdout.write('\n');
  }
}

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;
const counted = ({ projects, tasks }: { projects: number; tasks: number }): string => `${plural(projects, 'project')} and ${plural(tasks, 'task')}`;

/** The names of the sample projects that are there now. */
function sampleNames(): string {
  const ids = JSON.stringify(readSampleMarker(db)?.projects ?? []);
  const rows = db.prepare('SELECT name FROM projects WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC').all(ids) as { name: string }[];
  return rows.map((r) => r.name).join(', ');
}

/** Says what was done, or why nothing was. Returns the exit code. */
function sample(what: 'fill' | 'remove' | 'status'): number {
  if (what === 'status') {
    console.log(sampleIsPresent(db) ? `Sample data is present: ${counted(sampleCounts(db))} (${sampleNames()}).` : 'There is no sample data.');
    return 0;
  }
  if (what === 'fill') {
    const filled = fillSampleData(db, Date.now());
    if (!filled.added) {
      console.error(filled.note.plain);
      return 1;
    }
    console.log(`${filled.note.plain}\nThe projects: ${sampleNames()}.`);
    console.log('If VibMngr is running, it shows them within a few seconds.');
    return 0;
  }
  // Read before the removal, which leaves nothing to count.
  const counts = sampleCounts(db);
  const names = sampleNames();
  if (!removeSampleData(db)) {
    console.error('There is no sample data, so nothing was removed.');
    return 1;
  }
  console.log(`Sample data was removed: ${counted(counts)}.\nThe projects: ${names}.`);
  return 0;
}

/** Why the command did nothing, when the database is busy or the failure is one nobody expected. */
const failure = (e: unknown): string => isBusy(e)
  ? `${STOPPED}. ${BUSY_WORDS} Then run this command again.`
  : `${STOPPED} because something unexpected went wrong.\n${details(e)}`;

if (action) {
  try { process.exitCode = sample(action); }
  catch (e) {
    console.error(failure(e));
    process.exitCode = 1;
  }
} else {
  try {
    const pw = process.env.VIBMNGR_NEW_PASSWORD || await askPassword();
    // A first password means a new installation, which the next start must leave empty. Saved together with it.
    auth.setPassword(pw, (first) => { if (first) recordSampleChoice(db); });
    console.log('Password saved. All existing logins were signed out.');
  }
  catch (e) {
    console.error(e instanceof PasswordTooShortError ? `${e.message} ${NOT_SAVED}` : failure(e));
    process.exit(1);
  }
}
