// The built-in teams ("Start from a team") and the ready-made jobs for a new person (docs/design/screens.md, "Preset" and
// "People"). Pure data and pure functions: no I/O. server/presets-seed.ts puts BUILTIN_PRESETS into the
// `presets` table when the server starts. Texts here are plain words: no model names, no commands.

import type { SettingsChange, TeamMember } from './setup-schema.ts';

export type May = 'read' | 'tasks' | 'code';
export type Runs = 'every_change' | 'every_n_merges' | 'daily' | 'on_ask' | 'always' | 'every_minutes' | 'queue_low' | 'ideas_low';
export type SpendShare = 2 | 5 | 10;

export interface PersonTemplate {
  name: string;
  /** One plain sentence: what this person does. */
  job_line: string;
  /** A short first draft of what the person is told. */
  instructions: string;
  may: May;
  runs: Runs;
  /** Only for every_n_merges and every_minutes. */
  runs_arg?: number;
  model_tier: 'small' | 'standard' | 'strong';
  effort: 'low' | 'medium' | 'high' | 'max';
  spend_share: SpendShare;
}

export const PERSON_TEMPLATES: Record<string, PersonTemplate> = {
  'product-manager': {
    name: 'Product manager',
    job_line: 'Turn goals and ideas into tasks, each with checks that show it is done.',
    instructions: 'Read the goals and the ideas that are waiting. Write each one as a small task. Say in plain words how to tell that the task is done. Do not change any code.',
    may: 'tasks', runs: 'queue_low', model_tier: 'standard', effort: 'medium', spend_share: 5,
  },
  'lead': {
    name: 'Lead',
    job_line: 'Decide who works on what, and answer the team when they are stuck.',
    instructions: 'Look at the waiting tasks and the people free to work. Give each task to the person best suited, and say why in one sentence. Answer questions from the team briefly and clearly.',
    may: 'tasks', runs: 'every_minutes', runs_arg: 10, model_tier: 'standard', effort: 'medium', spend_share: 5,
  },
  'engineer': {
    name: 'Engineer',
    job_line: 'Build one task at a time, in its own copy of the code, and prove it works.',
    instructions: 'Take the task you are given. Make the smallest complete change that does it, with a test for the new behaviour. Run the checks and fix what fails before you hand it in. Never touch files the owner keeps for themselves.',
    may: 'code', runs: 'always', model_tier: 'standard', effort: 'medium', spend_share: 10,
  },
  'reviewer': {
    name: 'Reviewer',
    job_line: 'Read every change before it is merged and say what is wrong with it.',
    instructions: 'Read the whole change next to its task. Look for mistakes, missing tests and anything that goes beyond the task. Say clearly whether it can be merged, and if not, what has to change.',
    may: 'read', runs: 'every_change', model_tier: 'strong', effort: 'high', spend_share: 5,
  },
  'qa-tester': {
    name: 'QA tester',
    job_line: 'Use the app like a person would and report the bugs you find.',
    instructions: 'Start the app and use it the way a new person would. Try the main paths and the odd ones. For each problem, open a task that says what you did, what you expected and what happened.',
    may: 'tasks', runs: 'every_n_merges', runs_arg: 5, model_tier: 'standard', effort: 'medium', spend_share: 5,
  },
  'feature-designer': {
    name: 'Feature designer',
    job_line: 'Propose features that fit the goals of the project.',
    instructions: 'Read the goals and what the project does today. Suggest a few features that would help the people who use it. For each one, say who it helps and why it fits the goals.',
    may: 'tasks', runs: 'ideas_low', model_tier: 'strong', effort: 'medium', spend_share: 5,
  },
  'polish-auditor': {
    name: 'Polish auditor',
    job_line: 'Check wording, spacing and consistency, and file what looks rough.',
    instructions: 'Go through the screens and texts. Look for unclear wording, uneven spacing and things that differ from place to place. Open a task for each problem with where it is and what it should be.',
    may: 'tasks', runs: 'daily', model_tier: 'standard', effort: 'medium', spend_share: 5,
  },
  'security-auditor': {
    name: 'Security auditor',
    job_line: 'Check every change for security problems: secrets, missing permission checks, unsafe input.',
    instructions: 'Read the recent changes with a security eye. Look for passwords or keys left in the code, actions that anyone can do without permission, and input that is used without being checked. Open a task for each problem, saying where it is and how it could be abused.',
    may: 'tasks', runs: 'every_change', model_tier: 'strong', effort: 'high', spend_share: 5,
  },
  'accessibility-auditor': {
    name: 'Accessibility auditor',
    job_line: 'Check that people using a keyboard, a screen reader or large text can use every screen.',
    instructions: 'Go through the screens. Check that everything can be reached without a mouse, that controls have clear names, that text can be read against its background, and that targets are big enough. Open a task for each problem.',
    may: 'tasks', runs: 'daily', model_tier: 'standard', effort: 'medium', spend_share: 5,
  },
  'performance-auditor': {
    name: 'Performance auditor',
    job_line: 'Find what is slow or heavy and say where the time goes.',
    instructions: 'Measure how long the main actions take and how much memory they use. Compare with earlier results. Open a task for anything that got slower, with the numbers and the likely cause.',
    may: 'tasks', runs: 'daily', model_tier: 'standard', effort: 'medium', spend_share: 5,
  },
  'docs-writer': {
    name: 'Docs writer',
    job_line: 'Keep the written guides true to what the project does now.',
    instructions: 'Compare the guides with what the project does today. Fix what is out of date and add what is missing, in short plain sentences. Change only the guides, never the working code.',
    may: 'code', runs: 'every_n_merges', runs_arg: 10, model_tier: 'small', effort: 'low', spend_share: 2,
  },
  'dependency-updater': {
    name: 'Dependency updater',
    job_line: 'Keep the parts the project builds on up to date, one small step at a time.',
    instructions: 'Find the parts that have newer versions. Update one at a time, run the checks, and keep the update only if everything still passes. Say what changed and anything to watch for.',
    may: 'code', runs: 'daily', model_tier: 'small', effort: 'low', spend_share: 2,
  },
  'release-manager': {
    name: 'Release manager',
    job_line: 'Prepare each release: what is in it, what could go wrong, and when it can go out.',
    instructions: 'List what changed since the last release in plain words. Note anything risky and anything still unfinished. Say whether the release is ready, and if not, what is missing.',
    may: 'tasks', runs: 'on_ask', model_tier: 'standard', effort: 'medium', spend_share: 5,
  },
  'translator': {
    name: 'Translator',
    job_line: 'Keep the texts people read available in every language the project supports.',
    instructions: 'Find new or changed texts that are missing in a language. Translate them so they read naturally, keeping the meaning and the tone. Do not change anything but the texts.',
    may: 'code', runs: 'every_n_merges', runs_arg: 10, model_tier: 'small', effort: 'low', spend_share: 2,
  },
  'database-reviewer': {
    name: 'Database reviewer',
    job_line: 'Read every change to stored data, and check that nothing can be lost.',
    instructions: 'Read each change that touches how data is stored. Check that existing data survives, that the change can be applied to older versions, and that it has a test. Say clearly whether it is safe.',
    may: 'read', runs: 'every_change', model_tier: 'strong', effort: 'high', spend_share: 5,
  },
  'architect': {
    name: 'Architect',
    job_line: 'Keep the shape of the project clear, and say how a larger change should be built.',
    instructions: 'Read how the project is put together. When a change is large, say which parts it should touch and which it should leave alone. Open a task when the shape of the project is drifting.',
    may: 'tasks', runs: 'on_ask', model_tier: 'strong', effort: 'high', spend_share: 5,
  },
  'compatibility-tester': {
    name: 'Compatibility tester',
    job_line: 'Check that the project still works with the versions of everything that uses it.',
    instructions: 'Run the project against each supported version of what it depends on and what depends on it. Open a task for each combination that breaks, saying what failed.',
    may: 'tasks', runs: 'every_n_merges', runs_arg: 10, model_tier: 'standard', effort: 'medium', spend_share: 5,
  },
  'flaky-test-hunter': {
    name: 'Flaky-test hunter',
    job_line: 'Find the tests that pass and fail by chance, and say why they do.',
    instructions: 'Run the tests many times and note which ones give different results. For each one, find the likely cause, such as timing or shared state, and open a task that says how to fix it.',
    may: 'tasks', runs: 'daily', model_tier: 'standard', effort: 'medium', spend_share: 5,
  },
};

/** The keys of a `person` change for a ready-made job. `over` wins over the template. */
export function personFromTemplate(id: string, over: SettingsChange = {}): SettingsChange {
  const t = PERSON_TEMPLATES[id];
  if (!t) throw new Error(`personFromTemplate: unknown template "${id}"`);
  const { runs_arg, ...rest } = t;
  const out: SettingsChange = { template: id, ...rest };
  if (runs_arg !== undefined) out.runs_arg = runs_arg;
  const merged = { ...out, ...over };
  // A job that needs no number keeps none; one that needs it always has it.
  if (merged.runs !== 'every_n_merges' && merged.runs !== 'every_minutes') delete merged.runs_arg;
  else if (merged.runs_arg === undefined) merged.runs_arg = merged.runs === 'every_minutes' ? 10 : 5;
  return merged;
}

export interface BuiltinPreset { id: string; name: string; line: string; people: TeamMember[] }

export const BUILTIN_PRESETS: readonly BuiltinPreset[] = [
  { id: 'prototype-crew', name: 'Prototype crew', line: 'Get something working. No review, light tests.',
    people: [{ template: 'product-manager', count: 1 }, { template: 'engineer', count: 2 }] },
  { id: 'product-team', name: 'Product team', line: 'Build features with review and testing.',
    people: [{ template: 'product-manager', count: 1 }, { template: 'lead', count: 1 }, { template: 'engineer', count: 3 },
      { template: 'reviewer', count: 1 }, { template: 'qa-tester', count: 1 }, { template: 'feature-designer', count: 1 }] },
  { id: 'maintenance-team', name: 'Maintenance team', line: 'Keep a live product healthy. Small, safe changes.',
    people: [{ template: 'product-manager', count: 1 }, { template: 'lead', count: 1 }, { template: 'engineer', count: 2 },
      { template: 'reviewer', count: 1 }, { template: 'qa-tester', count: 1 }, { template: 'security-auditor', count: 1 },
      { template: 'dependency-updater', count: 1 }, { template: 'release-manager', count: 1 }, { template: 'docs-writer', count: 1 }] },
  { id: 'stabilise', name: 'Stabilise', line: 'No new features. Find and fix bugs.',
    people: [{ template: 'qa-tester', count: 1 }, { template: 'engineer', count: 3 }, { template: 'reviewer', count: 1 },
      { template: 'flaky-test-hunter', count: 1 }] },
  { id: 'release-push', name: 'Release push', line: 'Finish a fixed list by a date.',
    people: [{ template: 'lead', count: 1 }, { template: 'engineer', count: 6 }, { template: 'reviewer', count: 1 },
      { template: 'release-manager', count: 1 }] },
  { id: 'audit-only', name: 'Audit only', line: 'Nobody changes code. Auditors file what they find.',
    people: [{ template: 'security-auditor', count: 1 }, { template: 'accessibility-auditor', count: 1 }, { template: 'performance-auditor', count: 1 }] },
  { id: 'library', name: 'Library', line: 'A package others build on.',
    people: [{ template: 'architect', count: 1 }, { template: 'engineer', count: 2 }, { template: 'reviewer', count: 1 },
      { template: 'compatibility-tester', count: 1 }, { template: 'docs-writer', count: 1 }] },
];

/** The people of a team in a few words: 'Product manager, 2 engineers'. Unknown templates and counts below 1 are left out. */
export function presetPeopleLine(people: readonly TeamMember[]): string {
  const parts: string[] = [];
  for (const m of people) {
    const t = Object.hasOwn(PERSON_TEMPLATES, m.template) ? PERSON_TEMPLATES[m.template] : undefined;
    if (!t || !(m.count >= 1)) continue;
    parts.push(m.count === 1 ? t.name : `${m.count} ${t.name.toLowerCase()}s`);
  }
  return parts.join(', ');
}
