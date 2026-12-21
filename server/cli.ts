// Usage: node server/cli.ts set-password   (prompts; in a terminal, typing is not shown)   |   VIBMNGR_NEW_PASSWORD=... node server/cli.ts set-password
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { openDataOrStop, isBusy, BUSY_WORDS } from './db.ts';
import { Auth, MIN_PASSWORD } from './auth.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Keeps a copy in data/pre-update-copies/ first when this code has not opened the data before.
const db = openDataOrStop(resolve(process.env.VIBMNGR_DATA ?? join(root, 'data')), 'No password was saved', 'run this command again');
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
    console.error('\nNo password was saved. To choose one, run this command again.');
    process.exit(130);
  } finally {
    rl.close(); // puts the terminal back to normal
    process.stdout.write('\n');
  }
}

if (process.argv[2] === 'set-password') {
  const pw = process.env.VIBMNGR_NEW_PASSWORD || await askPassword();
  try { auth.setPassword(pw); console.log('Password saved. All existing logins were signed out.'); }
  catch (e) {
    console.error(isBusy(e) ? `No password was saved. ${BUSY_WORDS} Then run this command again.` : (e as Error).message);
    process.exit(1);
  }
} else {
  console.log('Commands: set-password');
}
