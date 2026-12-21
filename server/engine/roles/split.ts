// The product manager's split (docs/ARCHITECTURE.md "Retries and escalation"): when a task has failed too often, the
// product manager is asked to cut it into 2 to 5 smaller tasks whose files do not overlap, so nobody touches the same
// files. The answer is model output: only the fields in the schema are read, every part is checked, and a refusal says
// in plain words which part is wrong without repeating anything the model wrote. Making the job and the children is a
// later task.
import { filesOverlap } from '../../../shared/pick.ts';
import { parseExpect } from '../../../shared/runner-api.ts';
import type { CheckSpec } from '../../../shared/runner-api.ts';

export interface SplitChild { title: string; body: string; checks: CheckSpec[]; files: string[] }
export type SplitRead = { ok: true; children: SplitChild[] } | { ok: false; why: string };

export const MIN_CHILDREN = 2;
export const MAX_CHILDREN = 5;
const MAX_TITLE = 120;
/** Globs that mean the whole repository. */
const WHOLE_REPOSITORY = new Set(['*', '**', '**/*', '.', './']);

const object = (properties: Record<string, object>) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });

export const SPLIT_SCHEMA = object({
  can_split: { type: 'boolean', description: 'false when the task cannot be cut into parts that touch different files.' },
  reason: { type: 'string', description: 'One or two sentences: why it can or cannot be split.' },
  children: {
    type: 'array', description: `${MIN_CHILDREN} to ${MAX_CHILDREN} smaller tasks when can_split is true; empty otherwise. Their files must not overlap.`,
    items: object({
      title: { type: 'string', description: `A short title, at most ${MAX_TITLE} characters.` },
      body: { type: 'string', description: 'What this part is to do.' },
      checks: {
        type: 'array', description: 'The commands that say this part is done. At least one.',
        items: object({
          cmd: { type: 'string', description: 'A shell command, run from the top of the repository.' },
          expect: { type: 'string', description: '"exit0", or "contains:" followed by text the command must print.' },
        }),
      },
      files: { type: 'array', description: 'The files or globs this part will touch, from the top of the repository. Not shared with another part.', items: { type: 'string' } },
    }),
  },
});

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const no = (why: string): SplitRead => ({ ok: false, why });

/** A relative path or glob that is not the whole repository. */
function goodFile(f: string): boolean {
  if (!f || f.startsWith('/') || f.includes('\\') || WHOLE_REPOSITORY.has(f)) return false;
  return !f.split('/').includes('..');
}

/** Check the product manager's split answer. Reads only the schema's fields; never throws. */
export function readSplit(raw: unknown): SplitRead {
  if (!isObj(raw) || typeof raw.can_split !== 'boolean') return no('The answer about splitting the task could not be read.');
  if (!raw.can_split) return no('The product manager says the task cannot be split into separate parts.');
  const list = raw.children;
  if (!Array.isArray(list) || list.length < MIN_CHILDREN) return no('A split needs at least 2 parts.');
  if (list.length > MAX_CHILDREN) return no('A split may have at most 5 parts.');

  const children: SplitChild[] = [];
  for (let i = 0; i < list.length; i++) {
    const c: unknown = list[i];
    const part = `part ${i + 1}`;
    if (!isObj(c)) return no(`The ${part} could not be read.`);
    const title = typeof c.title === 'string' ? c.title.trim() : '';
    if (!title) return no(`The ${part} has no title.`);
    if (title.length > MAX_TITLE) return no(`The title of ${part} is too long.`);
    const body = typeof c.body === 'string' ? c.body.trim() : '';
    if (!body) return no(`The ${part} has no description.`);

    if (!Array.isArray(c.checks) || c.checks.length === 0) return no(`The ${part} has no checks.`);
    const checks: CheckSpec[] = [];
    for (const k of c.checks as unknown[]) {
      const cmd = isObj(k) && typeof k.cmd === 'string' ? k.cmd.trim() : '';
      const expect = isObj(k) && typeof k.expect === 'string' ? k.expect.trim() : '';
      if (!cmd) return no(`A check of ${part} has no command.`);
      if (!parseExpect(expect)) return no(`A check of ${part} does not say what a pass looks like.`);
      checks.push({ cmd, expect });
    }

    if (!Array.isArray(c.files)) return no(`The ${part} names no files.`);
    const files: string[] = [];
    for (const f of c.files as unknown[]) {
      const file = typeof f === 'string' ? f.trim() : '';
      if (typeof f !== 'string') return no(`A file of ${part} could not be read.`);
      if (!file) continue;
      if (!goodFile(file)) return no(`A file of ${part} is not a path inside the project, or covers the whole project.`);
      files.push(file);
    }
    if (files.length === 0) return no(`The ${part} names no files.`);
    children.push({ title, body, checks, files });
  }

  for (let i = 0; i < children.length; i++) {
    for (let j = i + 1; j < children.length; j++) {
      if (filesOverlap({ files: children[i].files, solo: false }, { files: children[j].files, solo: false })) return no(`Parts ${i + 1} and ${j + 1} would touch the same files.`);
    }
  }
  return { ok: true, children };
}
