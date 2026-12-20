// The adapters this runner can use, by kind. A job names the kind it wants; the runner finds it here.
import { fakeAdapter } from './fake.ts';
import type { ProviderAdapter } from './types.ts';

export interface AdapterRegistry {
  get(kind: string): ProviderAdapter | undefined;
  kinds(): string[];
  all(): ProviderAdapter[];
}

/** Builds a registry from a list. Later entries replace earlier ones of the same kind. */
export function registryOf(list: ProviderAdapter[]): AdapterRegistry {
  const byKind = new Map(list.map((a) => [a.kind, a]));
  return { get: (kind) => byKind.get(kind), kinds: () => [...byKind.keys()], all: () => [...byKind.values()] };
}

/** Every adapter that ships with the runner. (The Claude Code adapter is a later task.) */
export function defaultAdapters(): AdapterRegistry {
  return registryOf([fakeAdapter]);
}
