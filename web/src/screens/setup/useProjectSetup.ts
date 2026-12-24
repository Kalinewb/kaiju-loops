// The data side of "Add a project": finds the draft to resume (or makes one only when something is first entered),
// lets the owner take up another one or start from nothing, saves each change, and finishes.
// The server's routes: GET/POST /api/projects, PATCH /api/projects/:id, POST /api/projects/:id/finish.
import { useRef, useState } from 'react';
import type { Words } from '../../../../shared/api.ts';
import type { SettingsChange } from '../../../../shared/setup-schema.ts';
import { words } from '../../../../shared/words.ts';
import { ApiError, BAD_ANSWER, bothWords, recorded, rereadIfUnanswered } from '../../lib/api.ts';
import { markStale, useResource } from '../../lib/resource.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

interface Listed { id: string; name: string; setup_state: 'setting_up' | 'ready'; values: Record<string, unknown>; machines?: { value: string; label: string }[] }
interface Answer { projects: Listed[]; choices: { machines: { value: string; label: string }[] } }

/** A project that is still being set up. */
export interface Unfinished { id: string; values: Record<string, unknown> }

/** A change with a time limit. One that got no answer may have been made, so the lists are then read again. */
async function ask<T>(method: string, path: string, body: unknown) {
  try { return await recorded<T>(method, path, body, 'action_no_answer'); }
  catch (x) { rereadIfUnanswered(x); throw x; }
}

export function useProjectSetup() {
  const list = useResource<Answer>('/api/projects', ['loops', 'machines']);
  const [error, setError] = useState<Words | null>(null);
  // The draft in use. Set when the first change makes one, or when the owner picks one with "Continue".
  const made = useRef<Unfinished | null>(null);
  const making = useRef<Promise<unknown> | null>(null);
  const seen = useRef(false);
  // The saves of `change` that are on their way, and the last failure of one: a new object for each failure.
  const onWay = useRef(new Set<Promise<boolean>>());
  const failed = useRef<{ reason: Words } | null>(null);
  // The same for the saves sent past the form ("Use this stage"): no field holds them, so only this remembers them.
  const failedOutside = useRef<{ reason: Words } | null>(null);
  // How often the owner has switched drafts while the page is open. After the first time the newest is not resumed by itself.
  const [form, setForm] = useState(0);

  const projects = list.data?.projects ?? [];
  const settingUp = projects.filter((p) => p.setup_state === 'setting_up'); // the list is newest first
  const resumed = form === 0 ? settingUp[0] : undefined;
  const listed = made.current ? projects.find((p) => p.id === made.current!.id) : undefined;
  // Once the list has shown the draft, a later list without it means Undo removed it: start again from nothing.
  if (listed) seen.current = true;
  else if (made.current && seen.current && !list.refreshing) { made.current = null; seen.current = false; }
  const draft = made.current ? { id: made.current.id, values: listed?.values ?? made.current.values } : resumed ? { id: resumed.id, values: resumed.values } : null;
  // The server sends a draft its own list only when it differs from the shared one. A draft not listed yet has none.
  const own = projects.find((p) => p.id === draft?.id)?.machines;
  const draftId = useRef<string | null>(null);
  draftId.current = draft?.id ?? null;
  // A draft that was only just made is not in the list yet, and is the newest.
  const unfinished: Unfinished[] = draft && !listed && !resumed ? [draft, ...settingUp] : settingUp;

  /** Goes on with one unfinished project, or with null starts from nothing. The one left behind is kept. */
  async function switchTo(to: Unfinished | null): Promise<void> {
    if (making.current) await making.current.catch(() => {}); // the project being made belongs to the form being left
    const same = to !== null && to.id === draftId.current;
    made.current = to && { id: to.id, values: to.values }; // picked, so a newer one does not take its place
    seen.current = false;
    if (same) return; // open already: what is typed stays
    draftId.current = to?.id ?? null;
    setError(null);
    setForm((n) => n + 1);
  }

  const fail = (x: unknown) => {
    setError(bothWords(x));
    return false;
  };
  const saved = (changeId: string | undefined, text: string, undone?: () => void) => {
    setError(null);
    // `undone` is told only of an Undo that worked, also one that worked on "Try again".
    if (changeId) offerUndo(text, async () => { await undoChange(changeId); undone?.(); });
    markStale('loops');
  };

  /** Makes the draft. Call only when there is none; later callers wait for `making`. */
  async function make(c: SettingsChange): Promise<string> {
    const p = ask<{ id?: string; values?: Record<string, unknown> } | null>('POST', '/projects', c).then(({ reply, changeId }) => {
      if (!reply?.id) throw new Error(BAD_ANSWER);
      return { id: reply.id, values: reply.values ?? {}, changeId };
    });
    making.current = p;
    try {
      const { id, values, changeId } = await p;
      made.current = { id, values };
      saved(changeId, 'Started a new project.');
      return id;
    } finally { making.current = null; }
  }

  /** The draft's id, making an empty draft when there is none. A failure is thrown, for the caller to show beside its own button. */
  async function ensureDraft(): Promise<string> {
    if (making.current) await making.current.catch(() => {});
    return made.current?.id ?? draftId.current ?? make({});
  }

  async function send(c: SettingsChange, why?: (reason: Words, reached: boolean) => void): Promise<boolean> {
    if (making.current) await making.current.catch(() => {}); // a second answer waits for the project the first one makes
    try {
      const id = made.current?.id ?? draftId.current; // not yet re-rendered after the first POST
      if (!id) await make(c);
      else {
        const { reply, changeId } = await ask<{ values?: Record<string, unknown> } | null>('PATCH', `/projects/${encodeURIComponent(id)}`, c);
        if (!reply) throw new Error(BAD_ANSWER);
        if (made.current?.id === id) made.current = { id, values: reply.values ?? made.current.values };
        saved(changeId, 'Project details saved.');
      }
      return true;
    } catch (x) {
      failed.current = { reason: bothWords(x) };
      if (!why) failedOutside.current = failed.current;
      // A request that got no answer has a reason of its own to show; only a dropped connection has none.
      why?.(failed.current.reason, !(x instanceof ApiError && x.status === 0 && !(x.body as { code?: unknown } | undefined)?.code));
      return fail(x);
    }
  }

  /**
   * Saves one change. `why` is told the reason of a failure, and whether the server was reached at all. A caller that
   * passes it judges its own failures (the form does, field by field); `finish` remembers the others from the press on.
   */
  function change(c: SettingsChange, why?: (reason: Words, reached: boolean) => void): Promise<boolean> {
    const saving = send(c, why);
    onWay.current.add(saving);
    void saving.finally(() => onWay.current.delete(saving));
    return saving;
  }

  /** Take this when Finish is pressed, before anything is waited for, and hand it to `finish`. */
  const mark = () => failedOutside.current;

  /**
   * Finishes the setup, after the saves on their way. When one of them failed, or one sent past the form since the
   * press (`since`), nothing is finished and its reason is shown. The project's id when it is ready, with the server's note if it sent one; null when it could not be finished.
   * `undone` is called when the Undo offered for this finish has worked.
   */
  async function finish(undone?: () => void, since = mark()): Promise<{ id: string; note?: Words } | null> {
    if (making.current) await making.current.catch(() => {});
    const before = failed.current;
    while (onWay.current.size) await Promise.all(onWay.current); // also one that begins during the wait
    const lost = failed.current !== before ? failed.current : failedOutside.current !== since ? failedOutside.current : null;
    if (lost) {
      setError(lost.reason); // a save that went through meanwhile has cleared it
      return null;
    }
    const id = made.current?.id ?? draftId.current;
    if (!id) {
      setError(words('project_nothing_to_finish'));
      return null;
    }
    try {
      const { reply, changeId } = await ask<{ note?: Words } | null>('POST', `/projects/${encodeURIComponent(id)}/finish`, {});
      if (!reply) throw new Error(BAD_ANSWER);
      made.current = null; seen.current = false;
      saved(changeId, 'The project is set up and its loop can start.', undone);
      return { id, note: reply.note };
    } catch (x) { fail(x); return null; }
  }

  return {
    waiting: list.state === 'loading' || list.state === 'error',
    loadError: list.error,
    loadProblem: list.problem,
    reload: list.reload,
    values: draft?.values ?? {},
    choices: { machines: own ?? list.data?.choices?.machines ?? [] },
    /** True only once the list was read and held no machine. */
    noMachine: list.data?.choices?.machines.length === 0,
    draftId: draft?.id ?? null,
    unfinished, switchTo,
    /** Changes with each switch: key what holds typed text by it, so nothing typed moves to another project. */
    form,
    error, clearError: () => setError(null), change, mark, finish, ensureDraft,
  };
}
