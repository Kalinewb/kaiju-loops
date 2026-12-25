// Wordings: rules, presets, areas, approvals, checks.
import type { Template } from './words-parts.ts';
import { text, count, who, project, sensitive } from './words-parts.ts';

export const RULES_WORDS_1 = {
  refusal_project_gone: { tech: () => 'request refused: no project has this id', plain: () => 'This project is not in VibMngr any more. Choose another one. Nothing was changed.' },
  refusal_person_gone: { tech: () => 'request refused: no person has this id', plain: () => 'This person is not there any more. Nothing was changed.' },
  refusal_person_in_use: { tech: () => 'delete refused: the person is still referenced by tasks, rules or runs', plain: () => 'This person already has tasks, rules or past work, so they cannot be taken away. Nothing was changed.' },
  refusal_rule_gone: { tech: () => 'request refused: no rule has this id', plain: () => 'This rule is not there any more. Nothing was changed.' },
} satisfies Record<string, Template>;

export const RULES_WORDS_2 = {
  rule_no_wording: { tech: () => 'rule refused: labelTech or labelPlain is missing or empty', plain: () => 'Write the rule in both ways: a short technical line and a plain sentence. Nothing was changed.' },
  rule_person_elsewhere: { tech: () => 'rule refused: personId or thenPersonId names a person who is not in this project', plain: () => 'That person does not work on this project. Choose someone from this project. Nothing was changed.' },
  rule_bad_match: { tech: () => 'rule refused: match is not an object, or holds a key or value other than area, kind, failedMin, size or words', plain: () => 'VibMngr cannot read when this rule should count. A rule can look at the sensitive area, the kind of task, how often it failed, its size and words in its title. Nothing was changed.' },
  rule_no_person: { tech: () => 'rule refused: personId is missing or empty', plain: () => 'Choose who gets the task. Nothing was changed.' },
  rule_bad_tier: { tech: () => 'rule refused: tier is not small, standard or strong', plain: () => 'Choose how strong the model should be: Lighter, Standard or Stronger. Nothing was changed.' },
  rule_bad_place: { tech: (p) => `rule move refused: to is not an integer from 1 to ${count(p.n) ?? 0}`, plain: (p) => `Choose a place in the list, from 1 to ${count(p.n) ?? 0}. Nothing was changed.` },
  rule_added: { tech: (p) => `rule ${String(p.id ?? '')} added at ${count(p.n) ?? 0}`, plain: () => 'Rule added at the end of the list.' },
  rule_same: { tech: (p) => `rule ${String(p.id ?? '')} already looks like that`, plain: () => 'The rule already looks like that.' },
  rule_changed: { tech: (p) => `rule ${String(p.id ?? '')} changed`, plain: () => 'Rule changed.' },
  rule_at_place: { tech: (p) => `rule ${String(p.id ?? '')} is already at ${count(p.place) ?? 0}`, plain: () => 'This rule is already there.' },
  rule_moved: { tech: (p) => `rule ${String(p.id ?? '')} moved to ${count(p.place) ?? 0}`, plain: (p) => `Rule moved to place ${count(p.place) ?? 0}.` },
  rule_removed: { tech: (p) => `rule ${String(p.id ?? '')} removed`, plain: () => 'Rule removed.' },
  // Shown in a rule's row. (plain) person, loop.
  rule_other_loop: { tech: (p) => `rule person ${text(p.person, 'not named')} is in loop ${text(p.loop, 'not named')}: only that loop's picks go by this rule`, plain: (p) => `Only the loop "${text(p.loop, 'of that person')}" goes by this rule, because ${who(p.person, 'that person')} works there.` },
  rule_no_loop: { tech: (p) => `rule person ${text(p.person, 'not named')} is in a loop with job check: no loop goes by this rule`, plain: (p) => `No work is given by this rule, because ${who(p.person, 'that person')} only looks around and takes no tasks.` },
  // Also shown in a rule's row. area.
  rule_area_gone: { tech: (p) => `rule area "${text(p.area, 'not named')}" is not a sensitive area of this project: the rule's match can never hold`, plain: (p) => `There is no sensitive area "${text(p.area, '')}" in this project now, so this rule matches nothing.` },
  preset_name_taken: { tech: (p) => `preset refused: a preset is already called "${String(p.name ?? '')}" (letter case ignored)`, plain: () => 'There is already a preset with this name. Choose another name. Nothing was changed.' },
  preset_nobody: { tech: () => 'preset refused: the project has no working person made from a ready-made job', plain: () => 'There is nobody to save. A preset needs at least one working person with a ready-made job. Nothing was changed.' },
  preset_unknown_field: { tech: () => 'preset refused: the body holds a key other than name and line', plain: () => 'Only a name and a short line can be sent. Nothing was changed.' },
  preset_gone: { tech: () => 'request refused: no preset has this id', plain: () => 'This preset is not there any more. Nothing was changed.' },
  preset_builtin: { tech: () => 'preset removal refused: it is a built-in one', plain: () => 'This team comes with VibMngr, so it cannot be removed. Nothing was changed.' },
  preset_in_use: { tech: (p) => `preset removal refused: a loop uses it (${text(p.projects, 'project not named')})`, plain: (p) => `This preset is in use by ${text(p.projects, 'a project')}. Choose another preset there first. Nothing was changed.` },
  preset_saved: { tech: (p) => `preset ${String(p.id ?? '')} saved; left out: ${text(p.left, 'nobody')}`, plain: (p) => `Preset saved. It keeps who is in the team and how many.${text(p.left, '') ? ` Left out, because their job is your own: ${text(p.left, '')}.` : ''}` },
  preset_removed: { tech: (p) => `preset ${String(p.id ?? '')} removed`, plain: () => 'Preset removed.' },
  preset_file_unreadable: { tech: (p) => `preset file refused: ${text(p.problem, 'it could not be read')}`, plain: () => 'This file could not be read as a preset. Choose a preset file saved from VibMngr. Nothing was changed.' },
  preset_file_newer: { tech: () => 'preset file refused: its version is higher than this one reads', plain: () => 'This preset file was made by a newer VibMngr. Update VibMngr, then import it again. Nothing was changed.' },
  preset_file_nobody: { tech: () => 'preset file refused: "people" holds no job known here', plain: () => 'There is nobody in this preset file that VibMngr knows. Choose another file. Nothing was changed.' },
  preset_imported: { tech: (p) => `preset ${String(p.id ?? '')} imported as "${text(p.name, '')}"; unknown jobs left out: ${count(p.left) ?? 0}`, plain: (p) => `Preset added: ${text(p.name, 'from your file')}.${(count(p.left) ?? 0) > 0 ? ` Left out, because this VibMngr does not know ${count(p.left) === 1 ? 'the job' : `${count(p.left)} of the jobs`}.` : ''}` },
  area_no_name: { tech: () => 'area refused: name is missing, longer than 60 characters, or on more than one line', plain: () => 'Give the area a short name, on one line, of up to 60 letters. Nothing was changed.' },
  area_bad_paths: { tech: () => 'area refused: globs is not a list of 1 to 20 safe paths inside the repository', plain: () => 'List one to twenty files or folders inside the project, with no more than twenty in all. Nothing was changed.' },
  refusal_area_gone: { tech: () => 'request refused: no sensitive area has this id', plain: () => 'This area is not there any more. Nothing was changed.' },
  approvals_bad_kinds: { tech: () => 'approvals refused: approvals is not a list of every_change, high_risk, sensitive_area', plain: () => 'Choose from: every change, high-risk changes, changes in a sensitive area. Nothing was changed.' },
  checks_bad: { tech: () => 'checks refused: static and full must be lists of up to 20 {cmd, expect}, timeout_s a whole number from 30 to 21600', plain: () => 'Give each check a command on one line and what it should show: that it ends without an error, or a text its output contains. Up to 20 in each list. Nothing was changed.' },
  install_bad: { tech: () => 'install command refused: it must be text on one line of at most 300 characters', plain: () => 'Write how the packages are installed on one line, with at most 300 characters. Nothing was changed.' },
  area_added: { tech: (p) => `area ${String(p.id ?? '')} added`, plain: () => 'Area added. It now gets extra care.' },
  area_same: { tech: (p) => `area ${String(p.id ?? '')} already has that name`, plain: () => 'There is already an area with this name.' },
  area_removed: { tech: (p) => `area ${String(p.id ?? '')} removed; rules that name it: ${count(p.count) ?? 0}`, plain: (p) => { const n = count(p.count) ?? 0; return `Area removed. It no longer gets extra care.${n === 1 ? ' 1 rule names it and matches nothing now.' : n > 1 ? ` ${n} rules name it and match nothing now.` : ''}`; } },
  area_changed: { tech: (p) => `area ${String(p.id ?? '')} changed; rules renamed with it: ${count(p.count) ?? 0}`, plain: (p) => { const n = count(p.count) ?? 0; return `Area changed.${n === 1 ? ' 1 rule that names it was changed too.' : n > 1 ? ` ${n} rules that name it were changed too.` : ''}`; } },
  area_unchanged: { tech: (p) => `area ${String(p.id ?? '')} already has that name and those globs`, plain: () => 'That is saved already, so nothing was changed.' },
  area_name_taken: { tech: () => 'area refused: another area of this project has this name (letter case ignored)', plain: () => 'There is already an area with this name. Choose another name. Nothing was changed.' },
} satisfies Record<string, Template>;

/** The refusals of the people and 'Who gets what' routes. */
export const PEOPLE_RULES_REFUSAL_CODES = ['refusal_project_gone', 'refusal_person_gone', 'refusal_person_in_use', 'refusal_rule_gone'] as const satisfies readonly (keyof typeof RULES_WORDS_1 | keyof typeof RULES_WORDS_2)[];
/** The notes the 'Who gets what' routes answer with when a rule is added, changed, moved or removed. */
export const RULE_NOTE_CODES = ['rule_added', 'rule_same', 'rule_changed', 'rule_at_place', 'rule_moved', 'rule_removed'] as const satisfies readonly (keyof typeof RULES_WORDS_1 | keyof typeof RULES_WORDS_2)[];
/** What a rule's row says when the Build loop does not go by the rule, or the rule matches nothing. */
export const RULE_ROW_NOTE_CODES = ['rule_other_loop', 'rule_no_loop', 'rule_area_gone'] as const satisfies readonly (keyof typeof RULES_WORDS_1 | keyof typeof RULES_WORDS_2)[];
/** The six reasons the "Who gets what" rule form refuses what was sent. */
export const RULES_FORM_REFUSAL_CODES = ['rule_no_wording', 'rule_person_elsewhere', 'rule_bad_match', 'rule_no_person', 'rule_bad_tier', 'rule_bad_place'] as const satisfies readonly (keyof typeof RULES_WORDS_1 | keyof typeof RULES_WORDS_2)[];
/** The reasons the routes that save, import, export and remove the owner's presets refuse (a refused name carries the schema's own code). */
export const PRESET_REFUSAL_CODES = ['preset_name_taken', 'preset_nobody', 'preset_unknown_field', 'preset_gone', 'preset_builtin', 'preset_in_use', 'preset_file_unreadable', 'preset_file_newer', 'preset_file_nobody'] as const satisfies readonly (keyof typeof RULES_WORDS_1 | keyof typeof RULES_WORDS_2)[];
