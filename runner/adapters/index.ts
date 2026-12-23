// The adapters this runner can use, by kind. A job names the kind it wants; the runner finds it here.
import type { ProviderConnection } from '../../shared/runner-api.ts';
import { proxySecrets } from '../process.ts';
import type { Placed } from '../sandbox.ts';
import { claudeCodeSecrets, claudeCodeSignIn, createClaudeCodeAdapter } from './claude-code.ts';
import { fakeAdapter } from './fake.ts';
import { connectionEnvironment, createOpenAiCompatAdapter } from './openai-compat.ts';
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

/** The providers that sign in on the machine itself. The others keep nothing there. */
const SIGN_INS = new Map<string, (home: string, scratch: string) => Placed[]>([['claude-code', claudeCodeSignIn]]);

/** What a run sees of its provider's sign-in on this machine. `scratch` is an empty private folder of that run. */
export const signInFor = (kind: string, home: string, scratch: string): Placed[] => SIGN_INS.get(kind)?.(home, scratch) ?? [];

/** The providers that are reached at an address with a key. Their adapter says which environment variables carry them. */
const CONNECTIONS = new Map<string, (connection: ProviderConnection) => Record<string, string>>([['openai-compat', connectionEnvironment]]);

/** The environment a job of this provider kind gets from the connection the server sent. Other kinds get nothing. */
export const connectionEnvFor = (kind: string, connection: ProviderConnection | undefined): Record<string, string> =>
  (connection && CONNECTIONS.get(kind)?.(connection)) || {};

/** The secrets in the provider and proxy settings of this machine, read now: nothing that is written down may show them. */
export const machineSecrets = (): string[] => [...proxySecrets(), ...claudeCodeSecrets()];

/** Every adapter that ships with the runner. The OpenAI-compatible one lists no models here: each job names its own. */
export function defaultAdapters(): AdapterRegistry {
  return registryOf([fakeAdapter, createClaudeCodeAdapter(), createOpenAiCompatAdapter({ models: [] })]);
}
