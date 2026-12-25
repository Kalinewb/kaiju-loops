// "Who is in this loop" on the Loop page: one card per person (Law of Common Region), with a "Working" box and a "Change"
// button that opens that person's settings. It is given its rows and reports what was pressed; it fetches nothing.
// Resting keeps the person: nothing is deleted, so there is no Remove and no dialog; the caller offers Undo.
// A card starts with who the person is and what they do (Hick's Law, Chunking). Model, runs and share are one press away
// under "Details", which the browser keeps open or closed. A model row that needs the owner (provider removed) stays in sight.
import { useEffect, useId, useState } from 'react';
import type { Words } from '../../../../shared/api.ts';
import { SETUP, tierWord } from '../../../../shared/setup-schema.ts';
import type { Choices, Option, SettingsChange } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { useMode } from '../../lib/mode.ts';
import { SettingsForm } from '../../setup/SettingsForm.tsx';

/**
 * The Model line: "Claude · Standard" when the person's provider is among the choices, the tier word alone otherwise.
 * `removed` is a provider that is set but no longer listed: the line says so, and never shows its id.
 */
function modelLine(providerId: string | null | undefined, tier: string, choices?: Choices): { line: string; removed: boolean } {
  const word = tierWord(tier) ?? String(tier);
  const provider = providerId ? choices?.providers?.find((o) => o.value === providerId) : undefined;
  if (provider) return { line: `${provider.label} · ${word}`, removed: false };
  if (providerId && Array.isArray(choices?.providers)) return { line: `${word} · ${PROVIDER_REMOVED}`, removed: true };
  return { line: word, removed: false };
}

/** One person as GET /api/projects/:project/people gives them. */
export interface PersonRow {
  id: string; template: string; name: string; jobLine: string; instructions: string;
  may: string; runs: string; runsArg: number | null;
  providerId: string | null; modelTier: string; modelId: string | null; effort: string; spendShare: number;
  count: number; working: boolean; sort: number;
  /** The team's checking loop this person looks around in, given in the team's list only. */
  checkLoop?: string;
}

export const NOBODY = 'Nobody is in this loop yet.';
export const PROVIDER_REMOVED = 'its AI provider was removed. Press Change to pick another.';
export const RESTING_NOTE = 'Resting. Nothing is lost; turn Working on to bring them back.';

const FIELDS = SETUP.person.fields;
/** The words of one choice come from the schema, so they live in one place. */
function wordOf(key: string, value: unknown): string {
  const options: readonly Option[] = FIELDS.find((f) => f.key === key)?.options ?? [];
  const label = options.find((o) => o.value === value)?.label;
  if (label === undefined) return key === 'spend_share' ? `${value}%` : String(value);
  return label;
}

/**
 * The lead, the reviewer and the product manager have their own ways to get work, and their cards say when they run. When
 * everyone else works is their loop's to say.
 */
const OWN_WAY = ['lead', 'reviewer', 'product-manager'];
function runsWords(runs: string, n: number | null): string {
  switch (runs) {
    case 'every_change': return 'On every change';
    case 'every_n_merges': return `After every ${n ?? 5} merges`;
    case 'every_minutes': return 'Every few minutes';
    case 'daily': return 'Daily';
    case 'queue_low': return 'When the queue runs low';
    case 'ideas_low': return 'When ideas run low';
    case 'always': return 'Always';
    default: return 'When I ask';
  }
}

/** The stored person under the keys of the settings model. */
export const valuesOf = (p: PersonRow): Record<string, unknown> => ({
  template: p.template, job_line: p.jobLine, instructions: p.instructions, name: p.name, count: p.count, may: p.may,
  working: p.working, model_tier: p.modelTier, provider_id: p.providerId,
  model_id: p.modelId, effort: p.effort, spend_share: p.spendShare,
});

export function People({ rows, choices, load, onChange, heading, loopName }: {
  /** Says whose list this is, when it stands inside a loop's row. Its headings are then one level below the row's name. */
  heading?: string;
  /** That loop's name. The same person can stand in the team's list too, so the names of the controls here hold it. */
  loopName?: string;
  rows: PersonRow[];
  choices?: Choices;
  /** Who is at work now, one sentence each. */
  load?: Words[];
  /** Only what changed. Resolves to false when it was not saved, and the stored value comes back. */
  onChange: (id: string, change: SettingsChange) => unknown;
}) {
  const headingId = useId();
  const [Title, Name] = heading === undefined ? ['h2', 'h3'] as const : ['h4', 'h5'] as const;
  const advanced = useMode() === 'advanced';
  const [open, setOpen] = useState<string | null>(null);
  // What the box was set to, until the stored value catches up (or the save was refused).
  const [sent, setSent] = useState<Record<string, boolean>>({});
  useEffect(() => {
    setSent((s) => {
      const left = Object.entries(s).filter(([id, v]) => rows.find((r) => r.id === id)?.working !== v);
      return left.length === Object.keys(s).length ? s : Object.fromEntries(left);
    });
  }, [rows]);

  async function setWorking(id: string, working: boolean) {
    setSent((s) => ({ ...s, [id]: working }));
    let ok: unknown = false;
    try { ok = await onChange(id, { working }); } catch { ok = false; }
    if (ok === false) setSent((s) => { const { [id]: _gone, ...rest } = s; return rest; });
  }

  return (
    <section aria-labelledby={headingId} className="space-y-3">
      <Title id={headingId} className="text-lg font-semibold [overflow-wrap:anywhere]">{heading ?? 'Who is in this loop'}</Title>
      {!!load?.length && <p className="text-mut [overflow-wrap:anywhere]">{load.map((l) => (advanced ? l.tech : l.plain)).join(advanced ? ' · ' : ' ')}</p>}
      {rows.length === 0
        ? <p>{NOBODY}</p>
        : (
          <ul className="grid gap-3 sm:grid-cols-2">
            {rows.map((p) => {
              const working = sent[p.id] ?? p.working;
              const isOpen = open === p.id;
              const who = loopName === undefined ? p.name : `${p.name} in "${loopName}"`;
              const model = modelLine(p.providerId, p.modelTier, choices);
              const modelRow = <><dt>Model</dt><dd>{model.line}{advanced && p.modelId && <span className="mono ml-2">{p.modelId}</span>}</dd></>;
              const facts = 'grid grid-cols-[auto_1fr] gap-x-3 text-sm text-mut';
              return (
                <li key={p.id} className="box space-y-2 p-3">
                  <Name className="font-medium [overflow-wrap:anywhere]">{p.name}{p.count > 1 && <span className="ml-2 text-mut">x{p.count}</span>}</Name>
                  <p className="[overflow-wrap:anywhere]">{p.jobLine}</p>
                  {p.checkLoop !== undefined && <p className="text-sm [overflow-wrap:anywhere]">{`Looks around in "${p.checkLoop}".`}</p>}
                  <details>
                    {/* Not a flex box: that would take away the browser's own open and closed marker. */}
                    <summary aria-label={`Details: ${who}`} className="min-h-target cursor-pointer select-none py-2.5">Details</summary>
                    <dl className={facts}>
                      {!model.removed && modelRow}
                      {OWN_WAY.includes(p.template) && <><dt>Runs</dt><dd>{runsWords(p.runs, p.runsArg)}</dd></>}
                      <dt>Share of the spend</dt><dd>{wordOf('spend_share', p.spendShare)}</dd>
                    </dl>
                  </details>
                  {model.removed && <dl className={facts}>{modelRow}</dl>}
                  {!working && <p><span className="box px-2 py-1 text-sm font-medium">Resting</span></p>}
                  <label className="flex min-h-target cursor-pointer items-center gap-2 font-medium">
                    <input type="checkbox" aria-label={`Working: ${who}`} checked={working} onChange={(e) => { void setWorking(p.id, e.target.checked); }} />
                    Working
                  </label>
                  {!working && <p className="text-sm text-mut">{RESTING_NOTE}</p>}
                  <Button aria-expanded={isOpen} aria-label={`${isOpen ? 'Close' : 'Change'}: ${who}`} onClick={() => setOpen(isOpen ? null : p.id)}>{isOpen ? 'Close' : 'Change'}</Button>
                  {isOpen && <SettingsForm kind="person" key={p.id} values={valuesOf({ ...p, working })} choices={choices} onChange={(change) => onChange(p.id, change)} />}
                </li>
              );
            })}
          </ul>
        )}
    </section>
  );
}
