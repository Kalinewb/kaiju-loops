// The data side of "Add a project": finds the draft to resume (or makes one only when something is first entered),
// lets the owner take up another one or start from nothing, saves each change, and finishes. The address names the
// project ('/setup?project=<id>', or 'project=new' for one not made yet): a link can stand on one, and it follows the
// owner's choice, so that a reload shows the same page again (Jakob's Law).
// The server's routes: GET/POST /api/projects, PATCH /api/projects/:id, POST /api/projects/:id/finish.
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useInRouterContext, useLocation, useNavigate } from 'react-router-dom';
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

/** Whether a change ended without an answer, so that it may or may not have been done. */
const unanswered = (x: unknown) => x instanceof ApiError && (x.body as { code?: unknown } | undefined)?.code === 'action_no_answer';

/** In the address: no project is taken up, the form is for one not made yet. Never an id: those are random UUIDs. */
const NEW = 'new';

/**
 * `named` is what the page's address named when the page opened; a later change of the address is not followed.
 * `name` makes the address name the project now chosen, so that a reload opens it. It adds nothing to the history.
 */
function useAddress(): { named: string | null; name: (project: string) => void } {
  // The hook is also used on its own, where there is no address. That does not change while it is in use.
  const routed = useInRouterContext();
  const at = routed ? useLocation() : null;
  const navigate = routed ? useNavigate() : null;
  const [named] = useState(() => new URLSearchParams(at?.search).get('project'));
  const now = useRef(at); // what runs after a wait may be of an earlier draw
  now.current = at;
  // An answer can come after the owner has left the setup. It must not bring them back.
  const open = useRef(true);
  useLayoutEffect(() => {
    open.current = true;
    return () => { open.current = false; };
  }, []);
  const name = (project: string) => {
    if (!navigate || !now.current || !open.current) return;
    const { pathname, search, hash, state } = now.current;
    const query = new URLSearchParams(search);
    if (query.get('project') === project) return;
    query.set('project', project);
    void navigate({ pathname, search: `?${query}`, hash }, { replace: true, state });
  };
  return { named, name };
}

export function useProjectSetup() {
  const address = useAddress();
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
  // How often the owner has switched drafts while the page is open. After the first time none is resumed by itself.
  const [form, setForm] = useState(0);
  // After a first change that got no answer: the projects there were before it. One that is not among them may be its.
  const lost = useRef<Set<string> | null>(null);
  // The projects this page made. The list may not hold the newest of them yet.
  const ours = useRef<string[]>([]);
  // The project whose Finish got no answer, until it is known what came of it.
  const unsure = useRef<string | null>(null);
  // Set when the draft in use has left the list, until the address is put right.
  const dropped = useRef(false);

  const projects = list.data?.projects ?? [];
  const all = useRef(projects); // for what runs after a wait, which may be of an earlier draw
  all.current = projects;
  const settingUp = projects.filter((p) => p.setup_state === 'setting_up'); // the list is newest first
  // The one the address names, while it is unfinished; else the newest. None when it asks for a new one.
  const resumed = form === 0 && address.named !== NEW ? settingUp.find((p) => p.id === address.named) ?? settingUp[0] : undefined;
  const listed = made.current ? projects.find((p) => p.id === made.current!.id) : undefined;
  // Once the list has shown the draft, a later list without it means Undo removed it: start again from nothing.
  if (listed) seen.current = true;
  else if (made.current && seen.current && !list.refreshing) { made.current = null; seen.current = false; dropped.current = true; }
  const draft = made.current ? { id: made.current.id, values: listed?.values ?? made.current.values } : resumed ? { id: resumed.id, values: resumed.values } : null;
  // The server sends a draft its own list only when it differs from the shared one. A draft not listed yet has none.
  const own = projects.find((p) => p.id === draft?.id)?.machines;
  const draftId = useRef<string | null>(null);
  draftId.current = draft?.id ?? null;
  // A draft that was only just made is not in the list yet, and is the newest.
  const unfinished: Unfinished[] = draft && !listed && !resumed ? [draft, ...settingUp] : settingUp;

  // A finish without an answer that was done after all: the form is emptied, and no other project is opened by itself.
  useEffect(() => {
    if (!unsure.current || !projects.some((p) => p.id === unsure.current && p.setup_state === 'ready')) return;
    unsure.current = null; made.current = null; seen.current = false; draftId.current = null;
    setForm((n) => n + 1);
    address.name(NEW); // a reload does not open another one by itself either
  });

  // When that left the form empty, the address still names the removed project: a reload would open another one.
  useEffect(() => {
    if (!dropped.current) return;
    dropped.current = false;
    if (!draftId.current) address.name(NEW);
  });

  /** Goes on with one unfinished project, or with null starts from nothing. The one left behind is kept. */
  async function switchTo(to: Unfinished | null): Promise<void> {
    if (making.current) await making.current.catch(() => {}); // the project being made belongs to the form being left
    const same = to !== null && to.id === draftId.current;
    lost.current = null; unsure.current = null; // the owner has said which project is meant
    made.current = to && { id: to.id, values: to.values }; // picked, so a newer one does not take its place
    seen.current = false;
    address.name(to?.id ?? NEW);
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

  /**
   * Finds or makes the draft. Call only when there is none; later callers wait for `making`. After a first change that
   * got no answer, the list is asked first: a project that is new in it is the draft, and `sent` is false, as `c` is
   * still to be saved to it. When the list cannot be read, nothing is sent.
   */
  async function make(c: SettingsChange): Promise<{ id: string; sent: boolean }> {
    const p = (async () => {
      if (lost.current) {
        const { reply } = await ask<Answer | null>('GET', '/projects', undefined);
        if (!reply?.projects) throw new Error(BAD_ANSWER);
        const found = reply.projects.find((x) => x.setup_state === 'setting_up' && !lost.current!.has(x.id)); // newest first
        if (found) return { id: found.id, values: found.values, changeId: undefined, sent: false };
      }
      const before = new Set([...all.current.map((x) => x.id), ...ours.current]);
      try {
        const { reply, changeId } = await ask<{ id?: string; values?: Record<string, unknown> } | null>('POST', '/projects', c);
        if (!reply?.id) throw new Error(BAD_ANSWER);
        return { id: reply.id, values: reply.values ?? {}, changeId, sent: true };
      } catch (x) {
        if (unanswered(x)) lost.current ??= before; // the first one stands: its project may appear late
        throw x;
      }
    })();
    making.current = p;
    try {
      const { id, values, changeId, sent } = await p;
      made.current = { id, values };
      lost.current = null;
      ours.current.push(id);
      address.name(id);
      if (sent) saved(changeId, 'Started a new project.');
      return { id, sent };
    } finally { making.current = null; }
  }

  /** The draft's id, making an empty draft when there is none. A failure is thrown, for the caller to show beside its own button. */
  async function ensureDraft(): Promise<string> {
    while (making.current) await making.current.catch(() => {});
    return made.current?.id ?? draftId.current ?? (await make({})).id;
  }

  async function send(c: SettingsChange, why?: (reason: Words, reached: boolean) => void): Promise<boolean> {
    // A second answer waits for the project the first one makes. When that fails, only one of those waiting tries next.
    while (making.current) await making.current.catch(() => {});
    try {
      let id = made.current?.id ?? draftId.current; // not yet re-rendered after the first POST
      let sent = false;
      if (!id) ({ id, sent } = await make(c));
      if (!sent) {
        const { reply, changeId } = await ask<{ values?: Record<string, unknown> } | null>('PATCH', `/projects/${encodeURIComponent(id)}`, c);
        if (!reply) throw new Error(BAD_ANSWER);
        if (made.current?.id === id) made.current = { id, values: reply.values ?? made.current.values };
        saved(changeId, 'Project details saved.');
        // Found again after a lost answer, when the list handed it to the form before `make` could.
        if (lost.current && !lost.current.has(id)) address.name(id);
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
    // The page stays with this project, also when the list shows it as set up before the answer is here.
    made.current ??= { id, values: all.current.find((p) => p.id === id)?.values ?? {} };
    unsure.current = null;
    try {
      const { reply, changeId } = await ask<{ note?: Words } | null>('POST', `/projects/${encodeURIComponent(id)}/finish`, {});
      if (!reply) throw new Error(BAD_ANSWER);
      made.current = null; seen.current = false;
      address.name(id); // a reload finds this project, also when the address did not name it yet
      saved(changeId, 'The project is set up and its loop can start.', undone);
      return { id, note: reply.note };
    } catch (x) {
      if (unanswered(x)) unsure.current = id;
      fail(x);
      return null;
    }
  }

  return {
    /** What the address named when the page opened: a project's id, 'new', or nothing. */
    named: address.named,
    /** Whether the list holds that project as set up. */
    namedReady: projects.some((p) => p.id === address.named && p.setup_state === 'ready'),
    name: address.name,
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
