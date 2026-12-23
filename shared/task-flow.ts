// The words of "How a task is handled" (docs/design/screens.md, artboard 4), the same in Simple and Advanced.

export const TASK_FLOW_TITLE = 'How a task is handled';

export const TASK_STEPS = [
  { name: 'Intake', line: "an idea, a bug the tester found, an auditor's finding, a failing test" },
  { name: 'Triage (Product manager)', line: 'duplicate? size, kind, risk, checks; too big is split' },
  { name: 'Queue', line: 'repair first, then Critical, then the order of the goals' },
  { name: 'Build (Engineer)', line: 'one task, fresh start, checks its own work before handing over' },
  { name: 'Tests', line: 'what the stage asks for' },
  { name: 'Review (Reviewer)', line: 'blocking findings go back' },
  { name: 'Merge', line: 'automatic unless the risk rules say it is yours' },
  { name: 'Deploy and watch', line: 'the tester uses the result' },
] as const;

/** `to` is the step the task goes on from. An answered question puts its task back in the queue. */
export const TASK_WAYS_BACK: readonly { text: string; to: (typeof TASK_STEPS)[number]['name'] }[] = [
  { text: 'Failed: back to Build with what failed, up to 3 times', to: 'Build (Engineer)' },
  { text: 'Still failing: a stronger model, then split it, then it Needs you', to: 'Build (Engineer)' },
  { text: 'Unclear or risky: Needs you (a question with buttons)', to: 'Queue' },
];

export const TASK_NOTES = [
  'Severity is how bad a problem is (set by who found it). Priority is the order it is done in (set by the product manager from the goals).',
  'Triage ends in one of three: now, later, never.',
] as const;
