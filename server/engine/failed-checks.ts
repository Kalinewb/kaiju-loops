// The checks made from what a run reported as failing: the repair task's, and the search for the breaking change's.
import { parseExpect } from '../../shared/runner-api.ts';
import type { CheckSpec } from '../../shared/runner-api.ts';

/**
 * One check for each different pair of command and expectation, in the order of the report. A command listed twice with
 * different expectations is two checks: dropping one would let a repair pass while it still fails. An expectation that
 * is missing or not understood counts as 'exit0'.
 */
export function failedChecks(failures: { cmd: string; expect?: string }[]): CheckSpec[] {
  const checks = failures.map(({ cmd, expect }) => ({ cmd, expect: typeof expect === 'string' && parseExpect(expect) ? expect : 'exit0' }));
  return [...new Map(checks.map((c) => [JSON.stringify([c.cmd, c.expect]), c])).values()];
}
