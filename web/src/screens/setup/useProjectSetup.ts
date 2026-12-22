// The data side of "Add a project": finds the draft to resume (or makes one only when something is first entered),
// saves each change, and finishes. The server's routes: GET/POST /api/projects, PATCH /api/projects/:id, POST /api/projects/:id/finish.
import { useRef, useState } from 'react';
import type { SettingsChange } from '../../../../shared/setup-schema.ts';
import { ApiError, BAD_ANSWER } from '../../lib/api.ts';
import { markStale, useResource } from '../../lib/resource.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

interface Listed { id: string; name: string; setup_state: 'setting_up' | 'ready'; values: Record<string, unknown> }
interface Answer { projects: Listed[]; choices: { machines: { value: string; label: string }[] } }

const OFFLINE = "Can't reach VibMngr right now. Check your connection, then try again.";

/** One request. Returns what the server said and the id of the change it recorded, which Undo needs. */
async function call(method: string, path: string, body: unknown): Promise<{ reply: any; changeId: string | undefined }> {
  let res: Response, raw: string;
  try {
    res = await fetch('/api' + path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    raw = await res.text();
  } catch { throw new ApiError(0, { error: OFFLINE }); }
  let json: any;
  try { json = raw ? JSON.parse(raw) : undefined; } catch { json = undefined; }
  if (!res.ok) throw new ApiError(res.status, json);
  if (!json) throw new ApiError(res.status, { error: BAD_ANSWER });
  return { reply: json, changeId: res.headers?.get('x-change-id') ?? undefined };
}

export function useProjectSetup() {
  const list = useResource<Answer>('/api/projects', ['loops', 'machines']);
  const [error, setError] = useState<string | null>(null);
  // The draft in use. Set when the first change makes one, or when the page resumes one.
  const made = useRef<{ id: string; values: Record<string, unknown> } | null>(null);
  const making = useRef<Promise<unknown> | null>(null);
  const seen = useRef(false);

  const projects = list.data?.projects ?? [];
  const resumed = projects.find((p) => p.setup_state === 'setting_up'); // the list is newest first
  const listed = made.current ? projects.find((p) => p.id === made.current!.id) : undefined;
  // Once the list has shown the draft, a later list without it means Undo removed it: start again from nothing.
  if (listed) seen.current = true;
  else if (made.current && seen.current && !list.refreshing) { made.current = null; seen.current = false; }
  const draft = made.current ? { id: made.current.id, values: listed?.values ?? made.current.values } : resumed ? { id: resumed.id, values: resumed.values } : null;
  const draftId = useRef<string | null>(null);
  draftId.current = draft?.id ?? null;

  /** The failure's words are the server's own, which are plain. */
  const fail = (x: unknown) => { setError((x as Error).message || BAD_ANSWER); return false; };
  const saved = (changeId: string | undefined, text: string) => {
    setError(null);
    if (changeId) offerUndo(text, () => undoChange(changeId));
    markStale('loops');
  };

  /** Makes the draft. Call only when there is none; later callers wait for `making`. */
  async function make(c: SettingsChange): Promise<string> {
    const p = call('POST', '/projects', c);
    making.current = p;
    try {
      const { reply, changeId } = await p;
      made.current = { id: reply.id, values: reply.values ?? {} };
      saved(changeId, 'Started a new project.');
      return reply.id;
    } finally { making.current = null; }
  }

  /** The draft's id, making an empty draft when there is none. A failure is thrown, for the caller to show beside its own button. */
  async function ensureDraft(): Promise<string> {
    if (making.current) await making.current.catch(() => {});
    return made.current?.id ?? draftId.current ?? make({});
  }

  async function change(c: SettingsChange): Promise<boolean> {
    if (making.current) await making.current.catch(() => {}); // a second answer waits for the project the first one makes
    try {
      const id = made.current?.id ?? draftId.current; // not yet re-rendered after the first POST
      if (!id) await make(c);
      else {
        const { reply, changeId } = await call('PATCH', `/projects/${encodeURIComponent(id)}`, c);
        if (made.current?.id === id) made.current = { id, values: reply.values ?? made.current.values };
        saved(changeId, 'Project details saved.');
      }
      return true;
    } catch (x) { return fail(x); }
  }

  /** Finishes the setup. The project's id when it is ready, null when it could not be finished. */
  async function finish(): Promise<string | null> {
    if (making.current) await making.current.catch(() => {});
    const id = made.current?.id ?? draftId.current;
    if (!id) { fail(new Error('Fill in where the code is and a name first.')); return null; }
    try {
      const { changeId } = await call('POST', `/projects/${encodeURIComponent(id)}/finish`, {});
      made.current = null; seen.current = false;
      saved(changeId, 'The project is set up and its loop can start.');
      return id;
    } catch (x) { fail(x); return null; }
  }

  return {
    waiting: list.state === 'loading' || list.state === 'error',
    loadError: list.error,
    reload: list.reload,
    values: draft?.values ?? {},
    choices: { machines: list.data?.choices?.machines ?? [] },
    draftId: draft?.id ?? null,
    error, change, finish, ensureDraft,
  };
}
