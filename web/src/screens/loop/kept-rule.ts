// The unfinished new rule of each project, kept per device in localStorage, so a visit to another page (the form's own
// link leads to one) or loading the page again loses nothing. UX: what a person has put in is kept and an unfinished
// step waits for them (Postel's Law, Zeigarnik Effect). When the storage is blocked or full, the form still holds its
// choices while it is open. That a save is on its way is kept in memory only, so a page loaded again is never stuck.
// Why the last send was refused or had no answer is kept in memory too: it is said to a person who has left, and shown
// by the form they come back to (UX: Doherty Threshold, every press gets its answer).
import type { Words } from '../../../../shared/api.ts';
import { toast } from '../../lib/toast.ts';
import { TIER_OPTIONS } from '../../../../shared/setup-schema.ts';

export interface KeptRule {
  when: 'all' | 'area' | 'failed' | 'words';
  area: string; failed: string; words: string;
  person: string; tier: string; then: string;
  /** Whether "More choices" is open. */
  more: boolean;
}

/** The empty form. */
export const RULE_START: KeptRule = { when: 'all', area: '', failed: '2', words: '', person: '', tier: 'standard', then: '', more: false };

const keyOf = (project: string) => `vibmngr-draft-rule-${project}`;
const fields = Object.keys(RULE_START) as (keyof KeptRule)[];
const same = (a: KeptRule, b: KeptRule) => fields.every((k) => a[k] === b[k]);
/** Whether two rules say the same, whether or not "More choices" is open. */
const sameChoices = (a: KeptRule, b: KeptRule) => same(a, { ...b, more: a.more });

/** Both wordings of why a new rule was not added. */
type Reason = Pick<Words, 'plain' | 'tech'>;
const reasons = new Map<string, Reason>();
export const refusedRule = (project: string): Reason | null => reasons.get(project) ?? null;
export function forgetRefusal(project: string): void { reasons.delete(project); }

function isRule(x: unknown): x is KeptRule {
  if (!x || typeof x !== 'object') return false;
  const r = x as Record<string, unknown>;
  return fields.every((k) => typeof r[k] === typeof RULE_START[k])
    && ['all', 'area', 'failed', 'words'].includes(r.when as string)
    && (r.tier === '' || TIER_OPTIONS.some((t) => t.value === r.tier));
}

/** What was kept for this project, or null. Anything unreadable or of another shape counts as nothing kept. */
export function readRule(project: string): KeptRule | null {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(keyOf(project)) ?? 'null');
    if (isRule(stored) && !same(stored, RULE_START)) return stored;
  } catch { /* nothing kept */ }
  return null;
}

function unstore(project: string): void {
  try { localStorage.removeItem(keyOf(project)); } catch { /* nothing can be kept, so nothing is left */ }
}

/** Drops the unfinished rule and why it was not added. */
export function forgetRule(project: string): void {
  unstore(project);
  forgetRefusal(project);
}

/** Keeps the choices; a form that differs in nothing from its empty start keeps nothing. */
export function keepRule(project: string, rule: KeptRule): void {
  if (same(rule, RULE_START)) return unstore(project);
  // Choices that cannot be written must not leave older ones behind to come back later.
  try { localStorage.setItem(keyOf(project), JSON.stringify(rule)); } catch { unstore(project); }
}

/** An "Add a rule" form that is on screen. */
export interface OpenForm { current: () => KeptRule; sending: (on: boolean) => void; refused: (why: Reason) => void; close: () => void }

const forms = new Map<string, Set<OpenForm>>();
const onTheWay = new Set<string>();

export const ruleOnTheWay = (project: string) => onTheWay.has(project);

export function openForm(project: string, form: OpenForm): () => void {
  const all = forms.get(project) ?? new Set<OpenForm>();
  forms.set(project, all.add(form));
  return () => { all.delete(form); };
}

/**
 * Sends a new rule. When the server made it, what is kept goes and the form closes, also one opened again since the
 * send began, or none when the person has left. Choices changed meanwhile stay; opening "More choices" is no change.
 * `save` gives null when it was made, else why not: that is shown by the form, or said at once when none is on screen.
 */
export async function sendRule(project: string, sent: KeptRule, save: () => Promise<Reason | null>): Promise<Reason | null> {
  const open = () => [...forms.get(project) ?? []];
  forgetRefusal(project);
  onTheWay.add(project);
  open().forEach((f) => f.sending(true));
  let why: Reason | null;
  try { why = await save(); } finally {
    onTheWay.delete(project);
    open().forEach((f) => f.sending(false));
  }
  if (why !== null) {
    reasons.set(project, why);
    const shown = open();
    shown.forEach((f) => f.refused(why));
    const lead = 'The rule was not added. ';
    if (!shown.length) toast({ plain: lead + why.plain, tech: lead + why.tech }, { tone: 'bad' });
    return why;
  }
  const now = open().at(-1)?.current() ?? readRule(project);
  if (now && sameChoices(now, sent)) {
    forgetRule(project);
    open().forEach((f) => f.close());
  }
  return why;
}
