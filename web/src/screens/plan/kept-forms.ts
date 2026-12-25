// The forms on Plan in which something was changed and not yet saved, kept per device in localStorage, one key for each
// project, so leaving the screen, choosing another project or loading the page again loses nothing. UX: unfinished work is
// kept (Zeigarnik), and whatever the storage holds is read with care (Postel). When it is blocked or full, a form is still
// held by the page while it is open.
import { PLAN_ITEM_TEXT_MAX } from '../../../../shared/plan.ts';
import type { Part } from './PartField.tsx';

/** A form opened by "Change", with what the item said and where it was then. `blank`: "Save" found nothing written. */
export interface Edit { id: string; text: string; part?: Part; blank?: boolean; was: string; slice: Part }

/** Another part was chosen than the one the item was in. */
export const moved = (f: Edit): f is Edit & { part: Part } => f.part !== undefined && f.part !== f.slice;
export const changed = (f: Edit) => f.text !== f.was || moved(f);

/** Whether a form still holds what another one, of the same item, held. */
export const holds = (f: Edit, sent: Edit) => f.id === sent.id && f.text === sent.text && (f.part ?? f.slice) === (sent.part ?? sent.slice);

const keyOf = (project: string) => `vibmngr-draft-plan-items-${project}`;

const isPart = (x: unknown): x is Part => x === 'whole' || x === 'new' || (Number.isInteger(x) && (x as number) > 0);

function isEdit(x: unknown): x is Edit {
  if (!x || typeof x !== 'object') return false;
  const f = x as Record<string, unknown>;
  return typeof f.id === 'string' && typeof f.text === 'string' && typeof f.was === 'string' && isPart(f.slice) && (f.part === undefined || isPart(f.part));
}

/** What was kept for a project. Anything unreadable or of another shape counts as nothing kept. */
export function readForms(project: string | null): Edit[] {
  if (project === null) return [];
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(keyOf(project)) ?? '[]');
    if (Array.isArray(stored) && stored.every(isEdit)) {
      return stored.map(({ id, text, was, slice, part }) => ({ id, text: text.slice(0, PLAN_ITEM_TEXT_MAX), was, slice, part })).filter(changed);
    }
  } catch { /* nothing kept */ }
  return [];
}

/** Keeps the forms in which something was changed; with none the key is removed. */
export function writeForms(project: string | null, forms: readonly Edit[]): void {
  if (project === null) return;
  const kept = forms.filter(changed).map(({ blank: _, ...f }) => f);
  try {
    if (kept.length) {
      localStorage.setItem(keyOf(project), JSON.stringify(kept));
      return;
    }
  } catch { /* full or blocked: an older copy must not come back later, so it is removed below */ }
  try { localStorage.removeItem(keyOf(project)); } catch { /* nothing can be kept, so nothing is left */ }
}

type Listener = (sent: Edit) => void;
const open = new Map<string | null, Set<Listener>>();

/** Tells an open screen of a project what the server has saved from it, also when another drawing of it sent that. */
export function onSaved(project: string | null, listener: Listener): () => void {
  const all = open.get(project) ?? new Set<Listener>();
  open.set(project, all.add(listener));
  return () => { all.delete(listener); };
}

/** The server made the change in this form, so it is no longer kept. A form changed further since then stays. */
export function saved(project: string | null, sent: Edit): void {
  const kept = readForms(project);
  if (kept.some((f) => holds(f, sent))) writeForms(project, kept.filter((f) => !holds(f, sent)));
  open.get(project)?.forEach((listener) => listener(sent));
}
