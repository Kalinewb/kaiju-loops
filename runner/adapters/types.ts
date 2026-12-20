// The contract every AI provider adapter implements. The core (server and runner) knows only what is in this
// file: tiers, effort, access, budget and the result. Everything about one provider's command line, flags, output
// format or model names stays inside that provider's adapter file.

import type { ChildProcess, SpawnOptions } from 'node:child_process';

/** How strong a model a job needs. The core picks a tier; the adapter's model list maps it to a real model. */
export type Tier = 'small' | 'standard' | 'strong';
export type Effort = 'low' | 'medium' | 'high' | 'max';

export interface ModelInfo { id: string; tier: Tier; label: string }

/** What a run may touch. The runner's Spawner enforces it where the machine can; the adapter also asks its
 *  provider to respect it. */
export interface Access {
  mode: 'read' | 'write';
  /** Absolute folders the run may write to. Empty when mode is 'read'. */
  writable: string[];
  tools: ('read' | 'edit' | 'shell' | 'web')[];
  network: boolean;
}

/** Starts a process inside the runner's sandbox. Adapters must start every process through this. */
export type Spawner = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

/** One person doing one piece of work. */
export interface RoleRun {
  runId: string;
  cwd: string;
  /** The person's standing instructions. */
  system: string;
  /** This piece of work. */
  prompt: string;
  /** Provider-native model id, already resolved from the tier by the core. */
  model: string;
  effort: Effort;
  access: Access;
  budget: { maxUsd?: number; maxTokens?: number; maxSeconds: number };
  /** JSON Schema for an answer the core reads as data (a review verdict, shaped tasks). */
  output?: { schema: object };
  /** Secrets for this run, passed as environment variables. Never logged. */
  env: Record<string, string>;
  spawn: Spawner;
  signal: AbortSignal;
  log: (chunk: string) => void;
}

export type RunState = 'ok' | 'error' | 'limit' | 'timeout' | 'budget' | 'aborted' | 'env_failed';

export interface Usage {
  tokensIn: number;
  tokensOut: number;
  tokensCache?: number;
  costUsd?: number;
  /** True when the provider gave no cost and the adapter worked it out from tokens. */
  costEstimated: boolean;
}

/** A usage limit the provider reported during the run. */
export interface LimitSeen { window: 'five_hour' | 'week'; usedPct: number; resetsAt?: number }

export interface RoleResult {
  state: RunState;
  text: string;
  /** Present when `output.schema` was given and the answer matched it. */
  structured?: unknown;
  usage: Usage;
  /** Set when state is 'limit': which limit stopped the run and when it lifts. */
  limit?: { window: 'five_hour' | 'week' | 'rate' | 'quota'; resetsAt?: number; tech: string };
  limitsSeen: LimitSeen[];
  durationMs: number;
  exitCode?: number;
}

export interface Capabilities {
  /** Can change files itself. Without it the core gives the provider only reading jobs with a structured answer. */
  edits: boolean;
  shell: boolean;
  structured: boolean;
  reportsCost: boolean;
  reportsLimits: boolean;
}

export interface ProviderAdapter {
  /** 'claude-code', 'openai-compat', 'fake', and so on. Matches `providers.kind`. */
  kind: string;
  capabilities: Capabilities;
  models(): ModelInfo[];
  /** Is this provider usable on this machine right now? Both wordings, for the Loops screen. */
  check(env: Record<string, string>): Promise<{ ok: boolean; tech: string; plain: string }>;
  run(run: RoleRun): Promise<RoleResult>;
}
