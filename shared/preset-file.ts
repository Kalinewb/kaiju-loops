// A preset as a file: written out so it can be carried to another VibMngr, and read back. Pure: no I/O.
// Reading accepts what can be understood (unknown keys are passed over, a job this version does not know is left out
// and counted). The settings schema still checks the preset that comes out, as it does for every other preset.
import { PERSON_TEMPLATES } from './presets.ts';
import type { TeamMember } from './setup-schema.ts';

/** The number in the file that says how it is laid out. A higher one was made by a newer VibMngr. */
export const PRESET_FILE_VERSION = 1;
/** A longer text is not read at all. */
export const PRESET_FILE_MAX = 20_000;

export interface PresetFileContent { name: string; line: string; people: TeamMember[] }
export type PresetFileRead =
  // Not yet checked by the settings schema: the values are as the file holds them.
  | { ok: true; preset: { name: unknown; line: unknown; people: unknown[] }; left: number }
  | { ok: false; code: 'preset_file_unreadable' | 'preset_file_newer' | 'preset_file_nobody'; problem: string };

/** A line break or any other character that cannot be seen: not allowed in a name or a line. */
const HIDDEN = /[\p{Cc}\u2028\u2029]+/gu;

/** The text of the file. Only the name, the line and the jobs with their counts go in: nothing that points at this VibMngr. */
export function presetFileText({ name, line, people }: PresetFileContent): string {
  const oneLine = (s: string) => s.replace(HIDDEN, ' ');
  return `${JSON.stringify({
    vibmngr_preset: PRESET_FILE_VERSION,
    name: oneLine(name),
    line: oneLine(line),
    people: people.map(({ template, count }) => ({ template, count })),
  }, null, 2)}\n`;
}

/** A file name from a preset's name: plain letters, numbers and dashes, or "preset" when none are left. */
export function presetFileName(name: string): string {
  const plain = name.normalize('NFKD').replace(/\p{M}/gu, '').replace(/[^a-zA-Z0-9]+/g, '-').slice(0, 60).replace(/^-+|-+$/g, '');
  return `${plain || 'preset'}.json`;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const refused = (problem: string, code: 'preset_file_unreadable' | 'preset_file_newer' | 'preset_file_nobody' = 'preset_file_unreadable'): PresetFileRead =>
  ({ ok: false, code, problem });

/** Reads the text of a file back. `problem` is for the technical wording and never repeats what the file holds. */
export function readPresetFile(text: unknown): PresetFileRead {
  if (typeof text !== 'string') return refused('no text was sent as "file"');
  if (text.length > PRESET_FILE_MAX) return refused(`longer than ${PRESET_FILE_MAX} characters`);
  let data: unknown;
  // A byte order mark, which some editors put first, is passed over.
  try { data = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { return refused('not JSON'); }
  if (!isObject(data)) return refused('not a JSON object');
  const version = data.vibmngr_preset;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return refused('no version number in "vibmngr_preset"');
  if (version > PRESET_FILE_VERSION) return refused(`version ${version}, this one reads ${PRESET_FILE_VERSION}`, 'preset_file_newer');
  for (const key of ['name', 'line'] as const) {
    const v = data[key];
    if (typeof v === 'string' && v.search(HIDDEN) >= 0) return refused(`"${key}" holds a line break or a control character`);
  }
  if (!Array.isArray(data.people)) return refused('"people" is not a list');
  const people: unknown[] = [];
  const unknown = new Set<string>();
  for (const member of data.people as unknown[]) {
    if (!isObject(member) || typeof member.template !== 'string') return refused('an entry of "people" names no job');
    if (Object.hasOwn(PERSON_TEMPLATES, member.template)) people.push(member);
    else unknown.add(member.template);
  }
  if (!people.length) return refused(unknown.size ? 'no job in it is known here' : '"people" is empty', 'preset_file_nobody');
  return { ok: true, preset: { name: data.name ?? '', line: data.line ?? '', people }, left: unknown.size };
}
