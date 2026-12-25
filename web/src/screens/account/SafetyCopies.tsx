// Account, "Safety copies": the daily ones, those made on request and those kept before a copy was put back, "Put this
// copy back" on each, and "Make a copy now". UX: Fitts's Law and Chunking: that action stands above the lists, and the
// copies kept before a put-back are folded away with their number. A daily copy that failed is said here, where the owner can see it (visible
// status). Putting a copy back asks nothing first: the server keeps how things are now, and the message offers Undo,
// which puts that copy back. Nothing offers a download, because a copy holds the login.
import { useEffect, useRef, useState } from 'react';
import { dayMonthYear } from '../../../../shared/day-month.ts';
import { timeOfDay, timeOfDayWithSeconds } from '../../../../shared/time-of-day.ts';
import { Button } from '../../components/Button.tsx';
import { Fold, takeKeyboard } from '../../components/Fold.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { Paged } from '../../components/Paged.tsx';
import { Said, Words } from '../../components/Words.tsx';
import { bothWords, req } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { useResource } from '../../lib/resource.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo } from '../../lib/undo.ts';

/** `why` is on the copies of `manual` only; one without it was made on request. */
interface Copy { name: string; bytes: number; made: string | number; why?: 'asked' | 'restore' }
/** What GET /api/backups answers. `last_failure` is there only while the daily copy fails. */
export interface Backups { daily: Copy[]; manual: Copy[]; last_error: string | null; last_failure?: { tech: string; plain: string } }

const TOPICS = ['loops'] as const;

type Kind = 'daily' | 'manual';
/** What POST /api/backups/:kind/:name/restore answers. `kept` names the copy of how things were just before. */
interface PutBack { kept: string; note: { tech: string; plain: string } }
const putBack = (kind: Kind, name: string) => req<PutBack>('POST', `/backups/${kind}/${encodeURIComponent(name)}/restore`);
const PUT_BACK = 'Put this copy back';
// Putting the kept copy back stops the loops again, as any copy does.
const UNDONE = 'Undone. If a loop was running, press Start on Loops to run it again.';

/** Why there is no copy of today: both wordings, or the one sentence from a server that sends no more. */
export function CopyFailure({ backups }: { backups: Backups }) {
  return backups.last_failure ? <Words t={backups.last_failure} /> : <>{backups.last_error}</>;
}

const size = (bytes: number) => {
  const kb = Math.max(1, Math.round(bytes / 1000));
  return kb < 1000 ? `${kb} KB` : `${(bytes / 1_000_000).toFixed(1)} MB`;
};

/**
 * When each copy was made, as its row and its button say it, by `kind/name`. A copy of another year than this one says
 * its year. No two copies on the page read the same: those of one minute show their seconds, and those of one second
 * are numbered, the oldest first.
 */
function times(copies: { kind: Kind; copy: Copy }[]): Map<string, string> {
  const all = copies.map(({ kind, copy }) => ({ key: `${kind}/${copy.name}`, name: copy.name, made: new Date(copy.made).getTime() }))
    .sort((a, b) => a.made - b.made || a.name.localeCompare(b.name, undefined, { numeric: true }));
  const now = Date.now();
  const toMinute = (ms: number) => `${dayMonthYear(ms, now)} ${timeOfDay(ms)}`;
  const toSecond = (ms: number) => `${dayMonthYear(ms, now)} ${timeOfDayWithSeconds(ms)}`;
  return new Map(all.map((c) => {
    if (all.filter((o) => toMinute(o.made) === toMinute(c.made)).length === 1) return [c.key, toMinute(c.made)];
    const same = all.filter((o) => toSecond(o.made) === toSecond(c.made));
    return [c.key, same.length === 1 ? toSecond(c.made) : `${toSecond(c.made)} · ${same.indexOf(c) + 1} of ${same.length}`];
  }));
}

/** `folded`: the group stands in a Fold, which says its title. */
interface CopiesProps { title: string; line?: string; folded?: boolean; kind: Kind; copies: Copy[]; whens: Map<string, string>; busy: boolean; onPutBack: (kind: Kind, name: string) => void }

function Copies({ title, line, folded, kind, copies, whens, busy, onPutBack }: CopiesProps) {
  const advanced = useMode() === 'advanced';
  return (
    <div className="space-y-2">
      {!folded && <h3 className="text-lg">{title}</h3>}
      {line && <p>{line}</p>}
      {copies.length === 0 ? <p className="text-mut">None yet.</p> : (
        <Paged items={copies} label={title}>
          {(c) => {
            const when = whens.get(`${kind}/${c.name}`)!;
            return (
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <div className="figures min-w-0">
                  {when} · {size(c.bytes)}
                  {advanced && <span className="block break-all text-sm text-mut">{c.name}</span>}
                </div>
                <Button data-copy={`${kind}/${c.name}`} aria-label={`${PUT_BACK}: ${when}`} disabled={busy} onClick={() => onPutBack(kind, c.name)}>{PUT_BACK}</Button>
              </div>
            );
          }}
        </Paged>
      )}
    </div>
  );
}

export function SafetyCopies() {
  const { data, error, problem, reload } = useResource<Backups>('/api/backups', TOPICS);
  const [made, setMade] = useState(false);
  const [refused, setRefused] = useState<ReturnType<typeof bothWords> | null>(null);
  const [busy, once] = useOnce();
  // A message may have been missed since an earlier visit, so a list kept from then is read again.
  useEffect(() => { if (data) reload(); }, []);

  const heading = useRef<HTMLHeadingElement>(null);
  const alert = useRef<HTMLParagraphElement>(null);
  const section = useRef<HTMLElement>(null);
  /** The row whose copy was just put back; the keyboard goes back to it once the buttons are on again. */
  const [pressed, setPressed] = useState<string | null>(null);
  useEffect(() => { if (refused && !busy) alert.current?.focus(); }, [refused, busy]);
  useEffect(() => {
    if (!pressed || busy) return;
    // Found by the copy's name: the new copy moves the rows, and on E-ink the row can be on another page.
    const row = [...section.current!.querySelectorAll<HTMLElement>('button[data-copy]')].find((b) => b.getAttribute('data-copy') === pressed);
    // Opens the fold the row is in, if it is closed.
    takeKeyboard(row ?? heading.current);
    setPressed(null);
  }, [pressed, busy]);

  // The list reads again by itself after a change that worked (lib/api.ts).
  const make = () => once(async () => {
    setMade(false); setRefused(null);
    try { await req('POST', '/backups'); setMade(true); } catch (x) { setRefused(bothWords(x)); }
  });

  const restore = (kind: Kind, name: string) => void once(async () => {
    setMade(false); setRefused(null);
    let done: PutBack;
    try { done = await putBack(kind, name); } catch (x) { setRefused(bothWords(x)); return; }
    offerUndo(done.note.plain, () => putBack('manual', done.kept), UNDONE);
    // The new list first, so that the keyboard goes to where the row is now.
    await reload();
    setPressed(`${kind}/${name}`);
  });

  const asked = data?.manual.filter((c) => c.why !== 'restore') ?? [];
  const before = data?.manual.filter((c) => c.why === 'restore') ?? [];

  const beforeTitle = 'Made before a copy was put back';

  // Over all the groups and pages, so that a copy is never mistaken for one listed elsewhere.
  const whens = times([...(data?.daily ?? []).map((copy) => ({ kind: 'daily' as const, copy })), ...(data?.manual ?? []).map((copy) => ({ kind: 'manual' as const, copy }))]);

  return (
    <section ref={section} aria-labelledby="account-copies" className="space-y-3">
      <h2 ref={heading} id="account-copies" tabIndex={-1} className="text-xl">Safety copies</h2>
      <p>VibMngr copies its data every day and keeps the last seven. The copies stay on the computer that runs VibMngr. They hold your login, so they cannot be downloaded here.</p>
      {!data ? <LoadState error={error} problem={problem} onRetry={reload} /> : (
        <>
          {data.last_error && <p className="rounded-ui border border-warn bg-warns px-3 py-2 text-warn [overflow-wrap:anywhere]">Warning: <CopyFailure backups={data} /></p>}
          <Button disabled={busy} onClick={() => void make()}>Make a copy now</Button>
          <p role="status">{made && 'A safety copy was made.'}</p>
          {refused && <p ref={alert} role="alert" tabIndex={-1} className="text-bad [overflow-wrap:anywhere]"><Said {...refused} /></p>}
          {data.daily.length + data.manual.length > 0 && <p>Putting a copy back replaces your projects, tasks and settings with the ones in it. VibMngr first makes a copy of how things are now, so you can undo it, and keeps the ten newest of these. Your password, logins and access tokens stay.</p>}
          <Copies title="Made every day" kind="daily" copies={data.daily} whens={whens} busy={busy} onPutBack={restore} />
          <Copies title="Made when you asked" kind="manual" copies={asked} whens={whens} busy={busy} onPutBack={restore} />
          {before.length > 0 && (
            <Fold title={beforeTitle} count={before.length}>
              <Copies folded title={beforeTitle} line="Put one of these back to return to how things were before." kind="manual" copies={before} whens={whens} busy={busy} onPutBack={restore} />
            </Fold>
          )}
        </>
      )}
    </section>
  );
}
