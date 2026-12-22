// The chosen project, kept per device in localStorage (like the appearance) and shared by every component that asks:
// a change in one is seen by the others at once. 'all' means every project. UX: the chosen project stays chosen across screens.
import { useSyncExternalStore } from 'react';
import { useResource } from './resource.ts';

export const SCOPE_KEY = 'vibmngr-project';
export const ALL_PROJECTS = 'all';

const subs = new Set<() => void>();

/** What is stored; read each time, so a second page or a test that clears storage is always honest. */
export function getScope(): string {
  try { return localStorage.getItem(SCOPE_KEY) || ALL_PROJECTS; } catch { return ALL_PROJECTS; }
}

export function setScope(id: string) {
  try { localStorage.setItem(SCOPE_KEY, id || ALL_PROJECTS); } catch { /* the choice is lost when the page closes */ }
  subs.forEach((f) => f());
}

const subscribe = (f: () => void) => { subs.add(f); return () => { subs.delete(f); }; };

export interface ProjectChoice { id: string; name: string }

/**
 * Every project by name (the server route that lists them, read with the resource cache), and whether the list is known yet.
 * The same answer holds the machines that Loops and the setup offer, and the top bar reads it first. A machine that joins
 * announces only 'machines', so this listens to it too: otherwise the kept answer is not marked old and those screens open
 * on a list without the new machine.
 */
export function useProjectChoices(): { projects: ProjectChoice[]; known: boolean } {
  const { data, state } = useResource<{ projects?: { id: string; values: { name: string } }[] }>('/api/projects', ['loops', 'machines']);
  const list = Array.isArray(data?.projects) ? data.projects : [];
  const projects = list.map((p) => ({ id: p.id, name: p.values.name })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return { projects, known: state !== 'loading' };
}

/** The chosen project id, or 'all' (also when the list cannot be read or no longer holds it), and the setter. */
export function useScope(): [string, (id: string) => void] {
  const stored = useSyncExternalStore(subscribe, getScope, () => ALL_PROJECTS);
  const { projects, known } = useProjectChoices();
  const id = stored === ALL_PROJECTS || !known || projects.some((p) => p.id === stored) ? stored : ALL_PROJECTS;
  return [id, setScope];
}
