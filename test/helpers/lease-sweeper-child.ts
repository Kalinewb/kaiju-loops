// Started by engine-lease-rollback.test.ts in its own process: starts the lease sweeper with a short interval and then
// does nothing. If the timer kept the process alive, this would never end.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openData } from '../../server/db.ts';
import { engineContext } from '../../server/engine/context.ts';
import { startLeaseSweeper } from '../../server/engine/leases.ts';

const dir = mkdtempSync(join(tmpdir(), 'vibmngr-sweeper-'));
const db = openData(dir, () => {}, 'test-fingerprint');
startLeaseSweeper(engineContext({ db, dataDir: dir, now: () => Date.now(), publish: () => {} }), 50);
process.on('exit', () => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp folder */ } });
console.log('sweeper started');
