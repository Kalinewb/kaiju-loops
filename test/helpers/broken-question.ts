// Loaded with --import into the started command by server-cli-help-and-extra-words.test.ts: asking a question then
// fails for a reason nobody expected.
import readline from 'node:readline/promises';
import { syncBuiltinESMExports } from 'node:module';

readline.createInterface = () => { throw new Error('the terminal could not be read\nmore about it on a second line'); };
syncBuiltinESMExports();
