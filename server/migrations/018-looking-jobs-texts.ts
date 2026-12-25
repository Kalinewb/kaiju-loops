// Five ready-made jobs were told to start, run or measure things, and a job that only looks can only read. People made
// from them hold a copy of the old texts, which `personInstructions` would now take for the owner's own words. Each text
// that is still exactly the old ready-made one becomes the new one, the job line and the instructions each judged alone;
// a text the owner changed stays. The texts are copies on purpose: shared/presets.ts will change again, this file never.
import type { DatabaseSync } from 'node:sqlite';

interface Texts { job_line: string; instructions: string }

const CHANGED: { template: string; old: Texts; now: Texts }[] = [
  {
    template: 'qa-tester',
    old: {
      job_line: 'Use the app like a person would and report the bugs you find.',
      instructions: 'Start the app and use it the way a new person would. Try the main paths and the odd ones. For each problem, open a task that says what you did, what you expected and what happened.',
    },
    now: {
      job_line: 'Read the app the way a person would use it, and report the bugs you find.',
      instructions: 'Read the code and the texts of the screens, above all what changed lately. Follow the main paths and the odd ones. For each problem, open a task that says what the person does, what should happen and what happens instead. You cannot start the app, so report only what the code shows.',
    },
  },
  {
    template: 'performance-auditor',
    old: {
      job_line: 'Find what is slow or heavy and say where the time goes.',
      instructions: 'Measure how long the main actions take and how much memory they use. Compare with earlier results. Open a task for anything that got slower, with the numbers and the likely cause.',
    },
    now: {
      job_line: 'Read the code for what is likely to be slow or heavy, and say why.',
      instructions: 'Look behind the main actions for repeated work, lists that grow without a limit and large things loaded at once. Open a task for each problem, saying why it is slow or heavy, and where and when a person would notice. You cannot measure, so give no numbers.',
    },
  },
  {
    template: 'release-manager',
    old: {
      job_line: 'Prepare each release: what is in it, what could go wrong, and when it can go out.',
      instructions: 'List what changed since the last release in plain words. Note anything risky and anything still unfinished. Say whether the release is ready, and if not, what is missing.',
    },
    now: {
      job_line: 'Look over what was merged, and open a task for what should be fixed before a release.',
      instructions: 'Read what was merged since you last looked. Look for risky changes, unfinished parts and guides that are out of date. Open a task for each thing that should be fixed before a release, and say why it cannot wait. Report nothing when there is nothing.',
    },
  },
  {
    template: 'compatibility-tester',
    old: {
      job_line: 'Check that the project still works with the versions of everything that uses it.',
      instructions: 'Run the project against each supported version of what it depends on and what depends on it. Open a task for each combination that breaks, saying what failed.',
    },
    now: {
      job_line: 'Check that the code keeps to the versions the project says it works with.',
      instructions: 'Read which versions the project says it works with. Look for code that needs something newer, and for changes that would break a project that uses this one. Open a task for each problem that names the version and the file. You cannot run anything.',
    },
  },
  {
    template: 'flaky-test-hunter',
    old: {
      job_line: 'Find the tests that pass and fail by chance, and say why they do.',
      instructions: 'Run the tests many times and note which ones give different results. For each one, find the likely cause, such as timing or shared state, and open a task that says how to fix it.',
    },
    now: {
      job_line: 'Read the tests for ones that could pass or fail by chance, and say why.',
      instructions: 'Look in the tests for waits on the clock, fixed dates, shared state, and answers that depend on order or the network. Open a task for each problem that says how to fix it. You cannot run the tests.',
    },
  },
];

export function up(db: DatabaseSync): void {
  const jobLine = db.prepare('UPDATE people SET job_line = ? WHERE template = ? AND job_line = ?');
  const instructions = db.prepare('UPDATE people SET instructions = ? WHERE template = ? AND instructions = ?');
  for (const c of CHANGED) {
    jobLine.run(c.now.job_line, c.template, c.old.job_line);
    instructions.run(c.now.instructions, c.template, c.old.instructions);
  }
}
