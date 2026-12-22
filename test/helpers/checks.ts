// For tests of what runChecks does, not of what keeps it in: commands start directly on this machine, with the test's
// own environment. test/runner-checks-sandbox.test.ts covers the sandbox.
import type { CheckSandbox } from '../../runner/checks.ts';
import { passThroughSpawner } from '../../runner/process.ts';

export const unsandboxed: CheckSandbox = async () => ({ spawn: (command, args, options) => passThroughSpawner(command, args, { ...options, env: { ...process.env, ...options.env } }) });
