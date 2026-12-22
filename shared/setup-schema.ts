// The one settings model (docs/ARCHITECTURE.md section 7): what can be set on a project, a loop, a person and a preset.
// The wizard shows it one step at a time, the page shows every section, and the server checks a partial change with the
// same `validateChange`. It is data only (no functions in a field), so it can also be sent as JSON. Pure: no I/O.
//
// Keys are the column names of the data model (section 3). Values are stored values: times are epoch milliseconds and
// durations are seconds; a view turns them into dates and hours.

import { DEFAULT_STUCK_LIMITS, STUCK_LIMIT_RANGE } from './stuck.ts';

export type SetupKind = 'project' | 'loop' | 'person' | 'preset';
export const SETUP_KINDS: readonly SetupKind[] = ['project', 'loop', 'person', 'preset'];

export interface TeamMember { template: string; count: number }
export type SettingValue = string | number | boolean | null | string[] | TeamMember[];
/** Only what changes. */
export type SettingsChange = Record<string, SettingValue>;

export type InputType = 'text' | 'textarea' | 'number' | 'date' | 'select' | 'cards' | 'radio' | 'checkbox' | 'list' | 'team';
export interface Option { value: string | number; label: string; help?: string }
/** Choices only the server knows. The screen that shows the form hands them in. */
export type ChoiceSource = 'presets' | 'machines' | 'providers';
export type Choices = Partial<Record<ChoiceSource, readonly Option[]>>;

export interface Validation {
  required?: boolean;
  /** For numbers, in stored units. */
  min?: number;
  max?: number;
  maxLength?: number;
  format?: 'repository' | 'branch' | 'project_path';
}

export interface SetupField {
  key: string;
  label: string;
  /** One or two plain sentences. */
  help: string;
  input: InputType;
  options?: readonly Option[];
  optionsFrom?: ChoiceSource;
  default: SettingValue;
  validation: Validation;
  /** The wizard step it is asked in. */
  step: string;
  /** The page section it sits in. */
  section: string;
  /** In Simple mode it waits behind "More settings". */
  advanced: boolean;
  /** Shown only while another field has one of these values. */
  showIf?: { key: string; in: readonly (string | number | boolean)[] };
  /** Its value means something else under each choice in `showIf` (merges, minutes), so a new choice starts it from the default. */
  perChoice?: boolean;
  /** Emptying it stores null. */
  nullable?: boolean;
  /** What the blank choice of a list is called. */
  empty?: string;
  /** A number is shown divided by this (hours for a value stored in seconds). */
  scale?: number;
  /** Written after a number that is not one of the options. */
  unit?: string;
}

export interface Group { id: string; title: string }
export interface KindSchema { steps: readonly Group[]; sections: readonly Group[]; fields: readonly SetupField[] }

type Extra = Partial<Omit<SetupField, 'key' | 'label' | 'help' | 'input' | 'default' | 'step' | 'section'>>;
function field(key: string, input: InputType, label: string, help: string, fallback: SettingValue, step: string, section: string, extra: Extra = {}): SetupField {
  return { key, input, label, help, default: fallback, step, section, advanced: false, validation: {}, ...extra };
}
const options = (pairs: [string | number, string, string?][]): Option[] => pairs.map(([value, label, help]) => (help ? { value, label, help } : { value, label }));

const TEMPLATES = options([
  ['custom', 'Something else'], ['product-manager', 'Product manager'], ['lead', 'Lead'], ['engineer', 'Engineer'],
  ['reviewer', 'Reviewer'], ['qa-tester', 'QA tester'], ['feature-designer', 'Feature designer'],
  ['polish-auditor', 'Polish auditor'], ['security-auditor', 'Security auditor'], ['accessibility-auditor', 'Accessibility auditor'],
  ['performance-auditor', 'Performance auditor'], ['docs-writer', 'Docs writer'], ['dependency-updater', 'Dependency updater'],
  ['release-manager', 'Release manager'], ['translator', 'Translator'], ['database-reviewer', 'Database reviewer'],
  ['architect', 'Architect'], ['compatibility-tester', 'Compatibility tester'], ['flaky-test-hunter', 'Flaky-test hunter'],
]);
export const TEAM_MAX = 20;

const project: KindSchema = {
  steps: [
    { id: 'code', title: 'The code' }, { id: 'name', title: 'The name' },
    { id: 'machine', title: 'The machine' }, { id: 'stage', title: 'How careful' },
  ],
  sections: [{ id: 'code', title: 'Code' }, { id: 'care', title: 'Care' }],
  fields: [
    field('repo_url', 'text', 'Where is the code?', 'The web address of the repository, or a folder on the machine.', '', 'code', 'code',
      { validation: { required: true, maxLength: 500, format: 'repository' } }),
    field('main_branch', 'text', 'Main line', 'The branch everything merges into.', 'main', 'code', 'code',
      { advanced: true, validation: { required: true, maxLength: 200, format: 'branch' } }),
    field('release_branch', 'text', 'Release branch', 'Only if releases go to a branch of their own.', null, 'code', 'code',
      { advanced: true, nullable: true, validation: { maxLength: 200, format: 'branch' } }),
    field('name', 'text', 'Name', 'What you call this project.', '', 'name', 'code', { validation: { required: true, maxLength: 60 } }),
    field('machine_id', 'select', 'Runs on', 'The machine the loop works on.', null, 'machine', 'code',
      { optionsFrom: 'machines', nullable: true, empty: 'Not chosen yet' }),
    field('stage', 'cards', 'How careful should the loop be?', 'A change to a sensitive area is handled one level more carefully.', 'development', 'stage', 'care', {
      options: options([
        ['prototype', 'Prototype', 'Runs the tests the change brings. No review. Keeps going when tests fail on the main line.'],
        ['development', 'In development', 'Also tests what the change touches and reviews it. Stops to repair a failing main line.'],
        ['maintained', 'Maintained', 'Runs every test for each change, keeps changes small, and undoes one that breaks the main line.'],
      ]),
    }),
    field('owner_only_paths', 'list', 'Files only you may change', 'One file or folder per line. The loop leaves these alone.', [], 'stage', 'care',
      { advanced: true, validation: { maxLength: 300, format: 'project_path' } }),
  ],
};

const loop: KindSchema = {
  steps: [{ id: 'team', title: 'The team' }, { id: 'goal', title: 'The goal' }, { id: 'pace', title: 'The pace' }],
  sections: [{ id: 'team', title: 'Preset' }, { id: 'goal', title: 'Goal' }, { id: 'pace', title: 'Pace and limits' }],
  fields: [
    field('preset_id', 'cards', 'Preset', 'Start from a team. Everything below can still be changed.', null, 'team', 'team',
      { optionsFrom: 'presets', nullable: true }),
    field('goal', 'cards', 'What matters most for this loop?', 'You can change this at any time.', 'steady', 'goal', 'goal', {
      options: options([
        ['fast', 'Finish fast', 'Use everything available now. More engineers at once, stronger models, two attempts on hard tasks. The weekly limit can run out early.'],
        ['steady', 'Stay steady', 'The same amount of work every day. Never runs out before the week resets. Audits keep running.'],
        ['five_hour', 'Use each 5-hour limit', 'Spreads the work across each 5-hour window and uses it fully. The weekly limit is not watched.'],
        ['week', 'Make the week last', 'Spreads the work evenly, so the weekly limit runs out just as it resets.'],
        ['half', 'Leave room for me', 'Uses at most half of every 5-hour limit. The other half stays yours.'],
        ['full', 'Full speed', 'No pacing. It waits only when a provider says its limit is reached.'],
      ]),
    }),
    field('finish_by', 'date', 'Finish by', 'The day the work should be done.', null, 'goal', 'goal',
      { nullable: true, showIf: { key: 'goal', in: ['fast'] } }),
    field('week_share', 'select', 'Share of the week it may use', 'How much of the weekly limit this loop may spend.', 50, 'goal', 'goal',
      { options: options([[25, '25%'], [50, '50%'], [75, '75%']]), unit: '%', showIf: { key: 'goal', in: ['steady'] } }),
    field('engineers_max', 'number', 'Engineers at most', 'How many tasks are built at the same time.', 2, 'pace', 'pace',
      { validation: { required: true, min: 0, max: TEAM_MAX } }),
    field('max_attempts', 'number', 'Attempts before it asks you', 'After this many failed attempts the task waits for your answer.', 3, 'pace', 'pace',
      { advanced: true, validation: { required: true, min: 1, max: 10 } }),
    field('batch_merges', 'number', 'Merges between full test runs', 'All tests run on the main line after this many merges.', 5, 'pace', 'pace',
      { advanced: true, validation: { required: true, min: 1, max: 100 } }),
    field('batch_age_s', 'number', 'Hours between full test runs', 'All tests also run when this much time has passed.', 21600, 'pace', 'pace',
      { advanced: true, scale: 3600, validation: { required: true, min: 3600, max: 30 * 24 * 3600 } }),
    field('stuck_failures', 'number', 'Same failures before it counts as stuck', 'When this many attempts in a row fail the same way, the task is marked stuck and the lead is told.',
      DEFAULT_STUCK_LIMITS.sameFailures, 'pace', 'pace',
      { advanced: true, validation: { required: true, min: STUCK_LIMIT_RANGE.sameFailures[0], max: STUCK_LIMIT_RANGE.sameFailures[1] } }),
    field('stuck_hours', 'number', 'Hours in one stage before it counts as stuck', 'A task that stays this many hours in building, tests or review is marked stuck.',
      DEFAULT_STUCK_LIMITS.stageHours, 'pace', 'pace',
      { advanced: true, validation: { required: true, min: STUCK_LIMIT_RANGE.stageHours[0], max: STUCK_LIMIT_RANGE.stageHours[1] } }),
  ],
};

const person: KindSchema = {
  steps: [
    { id: 'job', title: 'The job' }, { id: 'name', title: 'The name' }, { id: 'may', title: 'What they may do' },
    { id: 'runs', title: 'When they run' }, { id: 'model', title: 'Their model' }, { id: 'spend', title: 'Their share' },
  ],
  sections: [{ id: 'job', title: 'Job' }, { id: 'work', title: 'What they may do, and when' }, { id: 'model', title: 'Model and spend' }],
  fields: [
    field('template', 'select', 'Start from', 'A ready-made job you can then change.', 'custom', 'job', 'job', { options: TEMPLATES }),
    field('job_line', 'textarea', 'What should this person do?', 'One or two sentences in your own words.', '', 'job', 'job',
      { validation: { required: true, maxLength: 500 } }),
    field('instructions', 'textarea', 'Full instructions', 'What this person is told before each job. You can read and change it.', '', 'job', 'job',
      { advanced: true, validation: { maxLength: 20000 } }),
    field('name', 'text', 'Name', 'What this person is called in the loop.', '', 'name', 'job', { validation: { required: true, maxLength: 60 } }),
    field('count', 'number', 'How many of them', 'Several work side by side on different tasks.', 1, 'name', 'job',
      { validation: { required: true, min: 1, max: TEAM_MAX } }),
    field('may', 'radio', 'May', 'What this person is allowed to do.', 'read', 'may', 'work', {
      options: options([['read', 'Read and report'], ['tasks', 'Open tasks'], ['code', 'Change code']]),
    }),
    field('runs', 'select', 'Runs', 'When this person starts work.', 'on_ask', 'runs', 'work', {
      // {runs_arg} is filled in with that field's number.
      options: options([
        ['every_change', 'On every change'], ['every_n_merges', 'After every {runs_arg} merges'], ['daily', 'Daily'], ['on_ask', 'When I ask'],
        ['always', 'Always'], ['every_minutes', 'Every few minutes'], ['queue_low', 'When the queue runs low'], ['ideas_low', 'When ideas run low'],
      ]),
    }),
    field('runs_arg', 'number', 'How many between runs', 'The number of merges, or of minutes, from one run to the next.', 5, 'runs', 'work',
      { validation: { required: true, min: 1, max: 10000 }, showIf: { key: 'runs', in: ['every_n_merges', 'every_minutes'] }, perChoice: true }),
    field('working', 'checkbox', 'Working', 'Turn off to let this person rest. Nothing is lost.', true, 'runs', 'work'),
    field('model_tier', 'select', 'How strong a model', 'A stronger one handles harder work and costs more.', 'standard', 'model', 'model', {
      options: options([['small', 'Lighter'], ['standard', 'Standard'], ['strong', 'Stronger']]),
    }),
    field('provider_id', 'select', 'AI provider', 'Whose AI this person uses.', null, 'model', 'model',
      { optionsFrom: 'providers', nullable: true, empty: 'The usual one' }),
    field('model_id', 'text', 'Exact model', 'Leave empty to use the one that fits the strength above.', null, 'model', 'model',
      { advanced: true, nullable: true, validation: { maxLength: 200 } }),
    field('effort', 'select', 'Effort', 'How long this person thinks before acting.', 'medium', 'model', 'model', {
      advanced: true, options: options([['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['max', 'Highest']]),
    }),
    field('spend_share', 'select', 'Share of the spend', 'The most this person may use of what the loop spends.', 5, 'spend', 'model',
      { options: options([[2, '2%'], [5, '5%'], [10, '10%']]), unit: '%' }),
  ],
};

const preset: KindSchema = {
  steps: [{ id: 'name', title: 'The preset' }, { id: 'people', title: 'The people' }],
  sections: [{ id: 'preset', title: 'Preset' }, { id: 'people', title: 'People' }],
  fields: [
    field('name', 'text', 'Name', 'What you call this team.', '', 'name', 'preset', { validation: { required: true, maxLength: 60 } }),
    field('line', 'text', 'What it is for', 'One line shown under the name.', '', 'name', 'preset', { validation: { maxLength: 200 } }),
    field('people', 'team', 'Who is in it', 'The people a loop gets when it starts from this preset.', [], 'people', 'people',
      { options: TEMPLATES.filter((t) => t.value !== 'custom'), validation: { required: true } }),
  ],
};

export const SETUP: Record<SetupKind, KindSchema> = { project, loop, person, preset };

/** The model strengths (Lighter, Standard, Stronger), taken from the person's `model_tier` field: their one source. */
export const TIER_OPTIONS: readonly Option[] = SETUP.person.fields.find((f) => f.key === 'model_tier')?.options ?? [];

/** The plain word for a model strength, or undefined when none matches (a legacy value). */
export function tierWord(tier: unknown): string | undefined {
  return TIER_OPTIONS.find((o) => o.value === tier)?.label;
}

/** What a new record of this kind starts with. */
export function defaultsOf(kind: SetupKind): SettingsChange {
  return Object.fromEntries(SETUP[kind].fields.map((f) => [f.key, structuredClone(f.default)]));
}

/** The stored or chosen value, or the default when there is none yet. A stored null counts only where none is a choice. */
export function valueOf(f: SetupField, values: Readonly<Record<string, unknown>>): SettingValue {
  const v = Object.hasOwn(values, f.key) ? (values[f.key] as SettingValue | undefined) : undefined;
  return v === undefined || (v === null && !f.nullable) ? f.default : v;
}

export function isShown(kind: SetupKind, f: SetupField, values: Readonly<Record<string, unknown>>): boolean {
  if (!f.showIf) return true;
  const other = SETUP[kind].fields.find((x) => x.key === f.showIf!.key)!;
  return f.showIf.in.includes(valueOf(other, values) as string);
}

/** Why a value was refused, in both wordings. */
export interface Problem { code: string; tech: string; plain: string }
export interface CheckContext {
  /** The machines, providers and presets that exist. A list that is left out is not checked. */
  choices?: Choices;
  /** Epoch ms. Given, a date before it is refused. */
  now?: number;
}
export type Checked = { ok: true; change: SettingsChange } | { ok: false; errors: Record<string, Problem> };

class Refused extends Error {
  readonly problem: Problem;
  constructor(code: string, tech: string, plain: string) { super(tech); this.problem = { code, tech, plain }; }
}
const refuse = (code: string, tech: string, plain: string): never => { throw new Refused(code, tech, plain); };
const wrongType = (key: string, wanted: string) => refuse('setup_wrong_type', `${key}: expected ${wanted}`, 'That value cannot be used here.');
const required = (key: string) => refuse('setup_required', `${key}: required`, 'Fill this in.');

/** A secret never belongs in a stored address. */
function checkRepository(key: string, v: string): void {
  if (/^https?:\/\/[^/?#]*@/i.test(v) || /^[a-z][a-z0-9+.-]*:\/\/[^/?#@]*:[^/?#]*@/i.test(v) || /[?&#](access_token|token|password)=/i.test(v)) {
    refuse('setup_secret_in_address', `${key}: the address carries a password or token`, 'Take the password or token out of the address. VibMngr never keeps one there.');
  }
  // Only these forms: git also takes addresses that run a command.
  const url = /^(https?|ssh|git|file):\/\/(?!-)(?![^/]*@-)\S+$/i.test(v);
  const short = /^[\w][\w.-]*@[\w][\w.-]*:(?!:)\S+$/.test(v);
  const folder = /^(\/|~\/)[^\n\r\0]+$/.test(v);
  if (!url && !short && !folder) refuse('setup_bad_address', `${key}: not a git address or an absolute folder`, 'Enter a web address, or a folder starting with / on the machine.');
}

const BRANCH = /^(?![-/.])(?!.*(\.\.|\/\/|\/\.|@\{|\.lock(\/|$)))[^\s~^:?*[\\\x00-\x1f\x7f]+(?<![./])$/;

function checkText(f: SetupField, v: string): void {
  const { maxLength, format } = f.validation;
  if (maxLength !== undefined && v.length > maxLength) refuse('setup_too_long', `${f.key}: longer than ${maxLength} characters`, `Keep this to ${maxLength} characters or fewer.`);
  if (format === 'repository') checkRepository(f.key, v);
  if (format === 'branch' && (v === '@' || !BRANCH.test(v))) refuse('setup_bad_branch', `${f.key}: not a valid git branch name`, 'That cannot be a branch name. Use letters, numbers, dashes and slashes, without spaces.');
  if (format === 'project_path' && (/^[/~]/.test(v) || v.split('/').includes('..') || /[\x00-\x1f]/.test(v))) {
    refuse('setup_bad_path', `${f.key}: not a path inside the repository`, 'Write files and folders inside the project, one per line.');
  }
}

function checkNumber(f: SetupField, v: unknown): number {
  if (typeof v !== 'number' || !Number.isSafeInteger(v)) return refuse('setup_not_whole', `${f.key}: not a whole number`, 'Enter a whole number.');
  const { min, max } = f.validation;
  const shown = (n: number) => n / (f.scale ?? 1);
  if (min !== undefined && v < min) refuse('setup_too_small', `${f.key}: ${v} is below ${min}`, `Enter ${shown(min)} or more.`);
  if (max !== undefined && v > max) refuse('setup_too_large', `${f.key}: ${v} is above ${max}`, `Enter ${shown(max)} or less.`);
  return v;
}

function checkTeam(f: SetupField, v: unknown): TeamMember[] {
  if (!Array.isArray(v)) return wrongType(f.key, 'a list of people');
  const seen = new Set<string>();
  return v.map((m: unknown) => {
    const { template, count } = (m ?? {}) as Partial<TeamMember>;
    const known = f.options!.some((o) => o.value === template);
    if (!known || seen.has(template!) || !Number.isInteger(count) || count! < 1 || count! > TEAM_MAX) {
      refuse('setup_bad_team', `${f.key}: each known template once, count 1 to ${TEAM_MAX}`, `Choose each person once, with 1 to ${TEAM_MAX} of them.`);
    }
    seen.add(template!);
    return { template: template!, count: count! };
  });
}

/** One value as it is to be stored (text trimmed, empty turned into null), or a thrown refusal. */
function checkValue(f: SetupField, raw: unknown, { choices, now }: CheckContext): SettingValue {
  const v = typeof raw === 'string' ? raw.trim() : raw;
  if (v === '' || v === null) {
    if (f.validation.required) required(f.key);
    if (f.nullable) return null;
    if (v === null) wrongType(f.key, 'a value');
  }
  switch (f.input) {
    case 'text': case 'textarea':
      if (typeof v !== 'string') return wrongType(f.key, 'text');
      if (v !== '') checkText(f, v);
      return v;
    case 'number': return checkNumber(f, v);
    case 'date': {
      if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return refuse('setup_bad_date', `${f.key}: not a time in epoch ms`, 'Pick a date.');
      if (now !== undefined && v < now) refuse('setup_past_date', `${f.key}: ${v} is in the past`, 'Pick today or a later day.');
      return v;
    }
    case 'checkbox': return typeof v === 'boolean' ? v : wrongType(f.key, 'true or false');
    case 'select': case 'cards': case 'radio': {
      const allowed = f.optionsFrom ? choices?.[f.optionsFrom] : f.options;
      if (allowed ? !allowed.some((o) => o.value === v) : typeof v !== 'string' || v === '') {
        refuse('setup_not_an_option', `${f.key}: not one of ${allowed?.map((o) => o.value).join(', ') || 'the choices'}`, 'Pick one of the choices.');
      }
      return v as string | number;
    }
    case 'list': {
      if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) return wrongType(f.key, 'a list of text');
      const list = v.map((x: string) => x.trim()).filter(Boolean);
      if (list.length > 100) refuse('setup_too_many', `${f.key}: more than 100 entries`, 'Keep this to 100 lines or fewer.');
      list.forEach((x) => checkText(f, x));
      if (f.validation.required && list.length === 0) required(f.key);
      return list;
    }
    case 'team': {
      const team = checkTeam(f, v);
      if (f.validation.required && team.length === 0) refuse('setup_required', `${f.key}: required`, 'Add at least one person.');
      return team;
    }
  }
}

/**
 * Checks a partial change: only the keys it holds. The views and the server use this one function, so what a form
 * accepts is what is stored. `change` may be anything that arrived over the network.
 */
export function validateChange(kind: SetupKind, change: unknown, context: CheckContext = {}): Checked {
  if (typeof change !== 'object' || change === null || Array.isArray(change)) {
    return { ok: false, errors: { '': { code: 'setup_not_a_change', tech: `${kind}: the change is not an object`, plain: 'Nothing was saved, because the change could not be read.' } } };
  }
  const out: [string, SettingValue][] = [];
  const errors: [string, Problem][] = [];
  for (const [key, raw] of Object.entries(change)) {
    const f = SETUP[kind].fields.find((x) => x.key === key);
    if (!f) {
      errors.push([key, { code: 'setup_unknown_field', tech: `${kind}: unknown field "${key}"`, plain: 'This setting does not exist, so it was not saved.' }]);
      continue;
    }
    try {
      out.push([key, checkValue(f, raw, context)]);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      errors.push([key, e.problem]);
    }
  }
  // fromEntries defines own keys, so a key such as "__proto__" stays an ordinary (refused) key.
  return errors.length ? { ok: false, errors: Object.fromEntries(errors) } : { ok: true, change: Object.fromEntries(out) };
}
