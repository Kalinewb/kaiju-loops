// The answer of GET /api/providers: the AI providers the server knows (Loops screen, "AI providers").
// Pure types; no I/O.
import type { Words } from './api.ts';

/** One provider. `how` is a short plain phrase and never holds a key; `machines` counts the machines that report it ready. */
export type ProviderEntry = {
  id: string;
  kind: string;
  name: string;
  how: string;
  connected: boolean;
  machines: number;
  /** Whether a key is saved for this openai-compat provider; false for every other kind. Never the key itself. */
  hasKey: boolean;
  /** How many people have chosen this provider. */
  usedBy: number;
  status: Words & { code: string };
  /** Why it is not connected (the newest machine's note), or null when connected or when no machine said anything. */
  note: Words | null;
};

/** `people` is the number of people in all projects. */
export type ProvidersAnswer = { providers: ProviderEntry[]; people: number };
