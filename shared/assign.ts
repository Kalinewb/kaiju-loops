// Who gets a task (docs/design/screens.md, "Who gets what"): the rules are tried in order and the first match wins.
// Pure: the server reads the rules and the task and stores what comes back.
//
// The reason is made here, in both wordings. The plain one never repeats ids, areas or words taken from the task or
// the rule's match, so only the owner's own rule label can put anything technical in it.

import type { Tier } from '../runner/adapters/types.ts';

type Size = 'S' | 'M' | 'L';

/** Every key that is present must hold. An empty match holds for every task. */
export interface AssignMatch {
  area?: string;
  kind?: string;
  failedMin?: number;
  size?: Size;
  /** Holds when the title or body has any of these as a whole word. */
  words?: string[];
}

export interface AssignRule {
  id: string;
  sort: number;
  match: AssignMatch;
  personId: string;
  tier?: Tier;
  thenPersonId?: string;
  labelTech: string;
  labelPlain: string;
}

export interface AssignTask {
  id: string;
  kind: string;
  size?: Size;
  failedAttempts: number;
  title: string;
  body?: string;
  /** The sensitive or named areas the planned files touch. */
  areas: string[];
}

export interface Assignment {
  rule: AssignRule | null;
  /** Null when no rule matched: the next free engineer takes the task. */
  personId: string | null;
  tier?: Tier;
  thenPersonId?: string;
  /** `assign_rule` when a rule decided, `assign_free` when none matched. The words are in shared/words.ts under the same code. */
  reason: { code: AssignReasonCode; tech: string; plain: string };
}

export type AssignReasonCode = 'assign_rule' | 'assign_free';

export const DEFAULT_RULES: AssignRule[] = [
  {
    id: 'database-changes', sort: 1, match: { area: 'database' },
    personId: 'engineer', tier: 'strong', thenPersonId: 'database-reviewer',
    labelTech: 'Database changes → Engineer (strong), then Database reviewer',
    labelPlain: 'Database changes go to an engineer, then a database reviewer',
  },
  {
    id: 'failed-twice', sort: 2, match: { failedMin: 2 },
    personId: 'engineer', tier: 'strong',
    labelTech: 'A task that failed twice → Engineer (strong)',
    labelPlain: 'A task that failed twice goes to an engineer',
  },
  {
    id: 'wording-and-spacing', sort: 3, match: { words: ['wording', 'spacing', 'copy', 'typo', 'padding', 'margin'] },
    personId: 'engineer', tier: 'small',
    labelTech: 'Wording and spacing → Engineer (small)',
    labelPlain: 'Wording and spacing go to an engineer',
  },
  {
    id: 'everything-else', sort: 4, match: {},
    personId: 'engineer', tier: 'standard',
    labelTech: 'Everything else → the next free engineer (standard)',
    labelPlain: 'Everything else goes to the next free engineer',
  },
];

const SETTING: Record<Tier, string> = { small: 'a lighter setting', standard: 'the standard setting', strong: 'a stronger setting' };
const SIZE: Record<Size, string> = { S: 'small', M: 'medium', L: 'large' };

/** A match as a technical line, key by key, so one the form cannot express is written the same way. */
export function matchTech(m: object): string {
  const parts = Object.entries(m).map(([key, value]) =>
    key === 'failedMin' ? `failed>=${value}` : `${key}:${Array.isArray(value) ? value.join(', ') : value}`);
  return parts.join(', ') || 'everything';
}

/** The first of `words` found whole in the title or the body, ignoring case. */
function findWord(task: AssignTask, words: string[]): string | undefined {
  return words.find((word) => {
    const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const whole = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'iu');
    return word !== '' && (whole.test(task.title) || whole.test(task.body ?? ''));
  });
}

/** What matched, for both wordings, or null when the rule does not hold for the task. */
function matchFacts(match: AssignMatch, task: AssignTask): { tech: string[]; plain: string[] } | null {
  const tech: string[] = [];
  const plain: string[] = [];
  const fact = (holds: boolean, techText: string, plainText: string) => {
    if (holds) { tech.push(techText); plain.push(plainText); }
    return holds;
  };

  const { area, kind, failedMin, size, words } = match;
  if (area !== undefined && !fact(task.areas.includes(area), `area ${area}`, 'touches a part of the project this rule watches')) return null;
  if (kind !== undefined && !fact(task.kind === kind, `kind ${kind}`, 'is the type of work this rule covers')) return null;
  if (failedMin !== undefined) {
    const times = task.failedAttempts === 1 ? '1 time' : `${task.failedAttempts} times`;
    if (!fact(task.failedAttempts >= failedMin, `failed attempts ${task.failedAttempts} (at least ${failedMin})`, `has failed ${times}`)) return null;
  }
  if (size !== undefined && !fact(task.size === size, `size ${size}`, `is a ${SIZE[size]} task`)) return null;
  if (words !== undefined) {
    const found = findWord(task, words);
    if (!fact(found !== undefined, `word "${found}"`, 'uses a word this rule looks for')) return null;
  }
  return { tech, plain };
}

/** The label for a rule the owner gave no plain one, built from what it matches and its tier. */
function plainLabel({ match, tier }: AssignRule): string {
  const conditions = [
    match.area !== undefined && 'touch a chosen part of the project',
    match.kind !== undefined && 'are a chosen type of work',
    match.failedMin !== undefined && `have failed ${match.failedMin === 1 ? 'once' : `${match.failedMin} times`} or more`,
    match.size !== undefined && `are ${SIZE[match.size]}`,
    match.words !== undefined && 'use certain words',
  ].filter(Boolean);
  const which = conditions.length ? `Tasks that ${conditions.join(' and ')} go` : 'Every task goes';
  return `${which} to the chosen person${tier ? ` on ${SETTING[tier]}` : ''}`;
}

const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Rules are tried in ascending `sort` order; the first that matches wins. */
export function assignTask(task: AssignTask, rules: AssignRule[]): Assignment {
  for (const [index, rule] of rules.toSorted((a, b) => a.sort - b.sort).entries()) {
    const facts = matchFacts(rule.match, task);
    if (!facts) continue;

    const { personId, tier, thenPersonId } = rule;
    const matched = facts.tech.length ? facts.tech.join(', ') : 'matches every task';
    const tech = `Task ${task.id}: rule ${index + 1} "${rule.labelTech}" matched (${matched}); `
      + `${tier ? `tier ${tier}` : 'no tier set'}.`;

    const why = facts.plain.length ? `This task ${facts.plain.join(' and ')}` : 'This rule covers any task that reaches it';
    const setting = tier ? ` It gets ${SETTING[tier]}.` : '';
    const plain = `${sentence(rule.labelPlain.trim() || plainLabel(rule))} ${why}.${setting}`;

    return { rule, personId, tier, thenPersonId, reason: { code: 'assign_rule', tech, plain } };
  }
  return {
    rule: null,
    personId: null,
    reason: {
      code: 'assign_free',
      tech: `Task ${task.id}: no assignment rule matched (${rules.length} tried); the next free engineer takes it.`,
      plain: 'No rule matched this task, so the next free engineer takes it.',
    },
  };
}
