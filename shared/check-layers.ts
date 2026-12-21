import type { CheckSpec } from './runner-api.ts';
import type { Rules } from './risk.ts';
import { matchesGlob } from './guard.ts';

/** A command to run when a change touches one of these paths. */
export interface AffectsRule { paths: string[]; check: CheckSpec }
/** A project's checks as stored in its check_config: the static layer, the affects rules and the full layer. */
export interface ProjectChecks { static: CheckSpec[]; affects: AffectsRule[]; full: CheckSpec[] }
export type CheckLayer = 'static' | 'own' | 'affected' | 'full';

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function readCheck(item: unknown): CheckSpec | null {
  if (typeof item === 'string') return item.trim() ? { cmd: item, expect: 'exit0' } : null;
  if (!isRecord(item) || typeof item.cmd !== 'string' || !item.cmd.trim()) return null;
  return { cmd: item.cmd, expect: typeof item.expect === 'string' && item.expect ? item.expect : 'exit0' };
}

function readChecks(value: unknown): CheckSpec[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => { const c = readCheck(item); return c ? [c] : []; });
}

function readAffects(value: unknown): AffectsRule[] {
  if (!Array.isArray(value)) return [];
  const rules: AffectsRule[] = [];
  for (const item of value) {
    if (!isRecord(item) || !Array.isArray(item.paths)) continue;
    const paths = item.paths.filter((p): p is string => typeof p === 'string' && p !== '');
    const check = readCheck({ cmd: item.cmd, expect: item.expect });
    if (paths.length && check) rules.push({ paths, check });
  }
  return rules;
}

/** Reads a project's stored check_config. Anything unreadable is left out; this never throws. */
export function readProjectChecks(json: string): ProjectChecks {
  let data: unknown;
  try { data = JSON.parse(json); } catch { data = null; }
  if (!isRecord(data)) return { static: [], affects: [], full: [] };
  return { static: readChecks(data.static), affects: readAffects(data.affects), full: readChecks(data.full) };
}

const same = (a: CheckSpec, b: CheckSpec) => a.cmd === b.cmd && a.expect === b.expect;

function once(checks: CheckSpec[], seen: CheckSpec[] = []): CheckSpec[] {
  const out: CheckSpec[] = [];
  for (const c of checks) if (![...seen, ...out].some((s) => same(s, c))) out.push(c);
  return out;
}

/** The check of every rule that any changed path matches, in the rules' order, each command once. */
export function affectedChecks(rules: readonly AffectsRule[], changed: readonly string[]): CheckSpec[] {
  return once(rules.filter((r) => r.paths.some((g) => changed.some((p) => matchesGlob(p, g)))).map((r) => r.check));
}

/** What the stage's test depth asks for: own = static; own_and_affected = static + affects; full = static + full. */
export function selectChecks(tests: Rules['tests'], project: ProjectChecks): ProjectChecks {
  return {
    static: project.static,
    affects: tests === 'own_and_affected' ? project.affects : [],
    full: tests === 'full' ? project.full : [],
  };
}

/** The layers to run, in order static, own, affected, full. Empty layers and commands an earlier layer has are left out. */
export function layersToRun(selected: ProjectChecks, own: CheckSpec[], changed: readonly string[]): { layer: CheckLayer; checks: CheckSpec[] }[] {
  const candidates: { layer: CheckLayer; checks: CheckSpec[] }[] = [
    { layer: 'static', checks: selected.static },
    { layer: 'own', checks: own },
    { layer: 'affected', checks: affectedChecks(selected.affects, changed) },
    { layer: 'full', checks: selected.full },
  ];
  const seen: CheckSpec[] = [];
  const out: { layer: CheckLayer; checks: CheckSpec[] }[] = [];
  for (const { layer, checks } of candidates) {
    const fresh = once(checks, seen);
    seen.push(...fresh);
    if (fresh.length) out.push({ layer, checks: fresh });
  }
  return out;
}
