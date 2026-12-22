// Loops, "AI providers": the models of an OpenAI-compatible provider, each with a strength. The list stays folded until
// asked for (Hick's Law) and nothing is read before that. An inline form (no dialog); Save replaces the whole list in the
// order shown and offers Undo (lawsofux: Undo instead of a confirmation).
import { useEffect, useRef, useState } from 'react';
import type { ProviderEntry } from '../../../../shared/providers.ts';
import { TIER_OPTIONS } from '../../../../shared/setup-schema.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Said } from '../../components/Words.tsx';
import { bothWords, recorded, req } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

const field = 'min-h-target w-full rounded-ui border border-field bg-panel px-3 text-fg';

interface Model { id: string; tier: string; label: string }
/** One line of the form. `saved` is the model as the server gave it, which a new line does not have. */
interface Line { key: number; name: string; tier: string; saved?: Model }
type Reply = { note: { plain: string } };

/** What is sent for a line: the server's label stays only while the name is the one it was given for. */
function entry({ name, tier, saved }: Line) {
  const id = name.trim();
  return saved && saved.id === id && saved.label !== id ? { id, tier, label: saved.label } : { id, tier };
}

export function ProviderModels({ p, reload }: { p: ProviderEntry; reload: () => void }) {
  const [open, setOpen] = useState(false);
  const [lines, setLines] = useState<Line[] | null>(null); // null: not read yet
  const [readError, setReadError] = useState<ReturnType<typeof bothWords> | null>(null);
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<ReturnType<typeof bothWords> | null>(null);
  const [refused, setRefused] = useState(0);
  const nextKey = useRef(0);
  const latestRead = useRef(0); // an answer that arrives after Cancel or a newer read is dropped
  const path = `/providers/${encodeURIComponent(p.id)}/models`;
  const blank = (): Line => ({ key: nextKey.current++, name: '', tier: 'standard' });

  // Keyboard place: while reading it waits on the form's place, then goes to the first name; a new line takes it; a
  // removed line hands it to "Add a model"; closing goes back to "Models"; a refusal goes to its line.
  const placeRef = useRef<HTMLDivElement>(null);
  const modelsRef = useRef<HTMLButtonElement>(null);
  const addRef = useRef<HTMLButtonElement>(null);
  const alertRef = useRef<HTMLParagraphElement>(null);
  const names = useRef(new Map<number, HTMLInputElement>());
  const wasOpen = useRef(false);
  const [move, setMove] = useState<{ to: number | 'place' | 'add' } | null>(null);
  useEffect(() => {
    if (!open && wasOpen.current) modelsRef.current?.focus();
    wasOpen.current = open;
  }, [open]);
  useEffect(() => {
    if (!move) return;
    if (move.to === 'place') placeRef.current?.focus();
    else if (move.to === 'add') addRef.current?.focus();
    else names.current.get(move.to)?.focus();
  }, [move]);
  useEffect(() => { if (refused > 0) alertRef.current?.focus(); }, [refused]);

  async function read() {
    const mine = ++latestRead.current;
    setLines(null); setReadError(null); setMove({ to: 'place' });
    try {
      const { models } = await req<{ models: Model[] }>('GET', path);
      if (mine !== latestRead.current) return;
      const next = models.length ? models.map((m) => ({ key: nextKey.current++, name: m.id, tier: m.tier, saved: m })) : [blank()];
      setLines(next);
      setMove({ to: next[0]!.key });
    } catch (x) { if (mine === latestRead.current) setReadError(bothWords(x)); }
  }
  function openForm() { setRefusal(null); setRefused(0); setOpen(true); void read(); }
  function close() { latestRead.current++; setOpen(false); setRefusal(null); }

  const change = (key: number, part: Partial<Line>) => setLines((list) => list && list.map((l) => (l.key === key ? { ...l, ...part } : l)));
  function add() {
    const line = blank();
    setLines((list) => [...(list ?? []), line]);
    setMove({ to: line.key });
  }
  function remove(key: number) {
    setLines((list) => list && list.filter((l) => l.key !== key));
    setMove({ to: 'add' });
  }

  async function save() {
    if (!lines || saving) return;
    setSaving(true); setRefusal(null);
    try {
      const { reply, changeId } = await recorded<Reply>('PUT', path, { models: lines.map(entry).filter((m) => m.id) });
      close();
      if (changeId) offerUndo(reply.note.plain, () => undoChange(changeId));
      else toast(reply.note.plain);
      reload();
    } catch (x) { setRefusal(bothWords(x)); setRefused((n) => n + 1); }
    finally { setSaving(false); }
  }

  if (!open) {
    return (
      <div className="space-y-2">
        <p className="text-mut">People who use this AI provider work with the models you list here.</p>
        <div><Button ref={modelsRef} aria-label={`Models of ${p.name}`} onClick={openForm}>Models</Button></div>
      </div>
    );
  }
  return (
    <div ref={placeRef} tabIndex={-1} className="space-y-2">
      {!lines ? (
        <>
          <LoadState error={readError?.plain ?? null} problem={readError} onRetry={() => void read()} />
          <div><Button onClick={close}>Cancel</Button></div>
        </>
      ) : (
        <form className="space-y-3" aria-label={`Models of ${p.name}`} onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {lines.map((l, i) => (
            <div key={l.key} className="flex flex-wrap items-start gap-2">
              <div className="min-w-0 flex-1">
                <Field label="Model name" hint={i === 0 ? 'Exactly as the service writes it.' : undefined}>
                  {(control) => (
                    <input {...control} ref={(el) => { if (el) names.current.set(l.key, el); else names.current.delete(l.key); }} type="text" maxLength={200} autoComplete="off" spellCheck={false}
                      value={l.name} onChange={(e) => change(l.key, { name: e.target.value })} className={`mono ${field}`} />
                  )}
                </Field>
              </div>
              <Field label="Strength">
                {(control) => (
                  <select {...control} value={l.tier} onChange={(e) => change(l.key, { tier: e.target.value })} className={field}>
                    {TIER_OPTIONS.map((o) => <option key={String(o.value)} value={String(o.value)}>{o.label}</option>)}
                  </select>
                )}
              </Field>
              {/* Level with the two controls, below their labels. */}
              <div className="pt-7"><Button aria-label={`Remove ${l.name.trim() || `line ${i + 1}`}`} onClick={() => remove(l.key)}>Remove</Button></div>
            </div>
          ))}
          <div><Button ref={addRef} onClick={add}>Add a model</Button></div>
          {refusal && <p ref={alertRef} tabIndex={-1} role="alert" className="text-bad"><Said {...refusal} /></p>}
          <div className="flex flex-wrap gap-2">
            <Button type="submit" variant="filled" disabled={saving} onClick={(e) => { e.preventDefault(); void save(); }}>Save models</Button>
            <Button onClick={close}>Cancel</Button>
          </div>
        </form>
      )}
    </div>
  );
}
