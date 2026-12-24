// "Choose a look" on Add a project (PRODUCT.md "From idea to a working app", step 2): three example screens drawn from the
// summary, to like, dislike, draw again or choose. Nothing is drawn until the owner asks, and nothing is built. Three, not
// ten (UX: Hick's Law), each with its picture first and the same two marks people know (Jakob's Law). A wait says what it
// is (Doherty), and choosing, or taking the choice back, is saved at once with Undo (Flow).
import { useEffect, useId, useRef, useState } from 'react';
import type { Ref } from 'react';
import { usd } from '../../../../shared/insights.ts';
import { LOOKS_MAX_SECONDS, MAX_LOOK_NOTE } from '../../../../shared/looks.ts';
import type { Looks } from '../../../../shared/looks.ts';
import { Button } from '../../components/Button.tsx';
import { Field } from '../../components/Field.tsx';
import { LockedFrame } from '../../components/LockedFrame.tsx';
import { offWhile, Saving } from '../../components/Saving.tsx';
import { Said, Words } from '../../components/Words.tsx';
import { bothWords, req, rereadIfUnanswered } from '../../lib/api.ts';
import { useHandOver } from '../../lib/hand-over.ts';
import { useMode } from '../../lib/mode.ts';
import { markStale, useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { cx, useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

/** What POST /api/projects/:id/looks/choose answers (server/routes/project-looks.ts). */
interface Chosen { changeId: string | null; note: { tech: string; plain: string } }
type Opinion = { opinion: { liked: number[]; disliked: number[]; note: string } };
type Mark = 'liked' | 'disliked';
/** A refused press: `at` is the card whose button it was, 'draw', or 'back'. */
interface Refused { at: number | 'draw' | 'back'; why: ReturnType<typeof bothWords> }

const PRESSED = 'underline decoration-2 underline-offset-8';

/** The cost itself, as every setup step says it. `partial`: some of the work reported no price, so the figure leaves it out. */
export const costWords = (cost: number, partial?: true) =>
  (cost > 0 ? `Cost: ${usd(cost, true)}${partial ? ', and some of the work reported no cost' : ''}.` : 'No cost was reported.');

/** What a model run for the start talk or the example screens cost, in one sentence. */
export const costLine = (cost: number, partial?: true) => `Nothing else was started. ${costWords(cost, partial)}`;

/** Whether a step that failed says its cost: it may have been paid for, and Try again pays again. One that used nothing does not. */
export const failedCostSaid = (cost: number, partial?: true) => cost > 0 || partial === true;

/**
 * Says after a cost that it is the sum of all tries, also the failed ones, so it is not read as the price of the last one.
 * Nothing is said of a sum that is 0 or that leaves work out.
 */
export const CoversAll = ({ cost, partial, words = 'This covers every try so far.', className }: {
  cost: number; partial?: true; words?: string; className?: string;
}) => (cost > 0 && !partial ? <p className={className}>{words}</p> : null);

/** The keyboard is in a field where text is typed. */
function typing(): boolean {
  const at = document.activeElement;
  if (at?.nodeName === 'TEXTAREA') return true;
  return at?.nodeName === 'INPUT' && !['checkbox', 'radio', 'range', 'button', 'submit'].includes(at.getAttribute('type') ?? 'text');
}

/** `line` is given for a refusal that takes the keyboard. */
const Refusal = ({ why, line }: { why: Refused['why']; line?: Ref<HTMLParagraphElement> }) => (
  <p ref={line} role="alert" tabIndex={line ? -1 : undefined} className="text-bad"><Said {...why} /></p>
);

export function ChooseLook({ draftId }: { draftId: string }) {
  const path = `/projects/${encodeURIComponent(draftId)}/looks`;
  const read = useResource<Looks>(`/api${path}`, ['loops', 'machines']);
  const advanced = useMode() === 'advanced';
  const [busy, once] = useOnce(); // one request at a time: the buttons that send one are off while it is on its way
  const savingId = useId();
  const sends = offWhile(busy, savingId);
  const [refused, setRefused] = useState<Refused | null>(null);
  // What the last request for screens was answered with, shown until they have been read again.
  const [sent, setSent] = useState<{ looks: Looks; over: Looks | undefined } | null>(null);
  const [note, setNote] = useState('');
  // Marks name screens by place, so they belong to one drawing and are gone when other screens are shown.
  const [marked, setMarked] = useState<{ of: string; marks: (Mark | undefined)[] }>({ of: '', marks: [] });
  const latest = useRef(read.data);
  latest.current = read.data;

  const looks = sent && sent.over === read.data ? sent.looks : read.data;
  const state = looks?.state;
  const drawn = state === 'done' ? JSON.stringify(looks!.looks) : '';
  const marks = marked.of === drawn ? marked.marks : [];

  const heading = useRef<HTMLHeadingElement>(null);
  const chosenMark = useRef<HTMLParagraphElement>(null);
  const chooseButtons = useRef<(HTMLButtonElement | null)[]>([]);
  const alertLine = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (refused?.at === 'back') alertLine.current?.focus(); }, [refused]);

  const keep = useHandOver();

  // When a drawing that was waited for has ended, what was refused during the wait is no longer true. Screens that arrived
  // get the keyboard, but not out of a field. Screens that were already there when the page opened move nothing.
  const waited = useRef(false);
  useEffect(() => {
    if (state === 'waiting' || state === 'drawing') { waited.current = true; return; }
    if (!waited.current || state === undefined || state === 'none') return;
    waited.current = false;
    setRefused(null);
    if (state === 'done' && !typing()) heading.current?.focus();
  }, [state]);
  // Why nothing could be drawn is old news once it can be again.
  const canDraw = looks?.can_draw;
  useEffect(() => { if (canDraw) setRefused(null); }, [canDraw]);

  const draw = (body: Partial<Opinion>) => once(async () => {
    setRefused(null);
    keep(() => heading.current);
    const typed = note;
    try {
      const reply = await req<Looks>('POST', path, body, 'action_no_answer');
      waited.current = true;
      setSent({ looks: reply, over: latest.current });
      setNote((now) => (now === typed ? '' : now)); // what was typed during the wait stays
      setMarked({ of: '', marks: [] });
    } catch (x) {
      setRefused({ at: 'draw', why: bothWords(x) });
      if (!rereadIfUnanswered(x)) read.reload();
    }
  });

  // Back to the finished examples from before. Nothing new is drawn.
  const goBack = () => once(async () => {
    setRefused(null);
    keep(() => heading.current);
    try {
      const reply = await req<Looks>('POST', `${path}/back`, undefined, 'action_no_answer');
      waited.current = false; // these were not waited for, so the keyboard stays where the person has moved it
      setSent({ looks: reply, over: latest.current });
      markStale('loops'); // the mock and the promises come back too
    } catch (x) {
      setRefused({ at: 'back', why: bothWords(x) });
      if (!rereadIfUnanswered(x)) read.reload();
    }
  });
  const backButton = looks?.back && <Button {...sends} onClick={goBack}>Go back to the last examples</Button>;

  // `look` is the card's place to choose it, or null to take the choice back; `to` gets the keyboard from the button.
  const choose = (place: number, look: number | null, to: () => HTMLElement | null) => once(async () => {
    setRefused(null);
    keep(to);
    try {
      const done = await req<Chosen>('POST', `${path}/choose`, { look }, 'action_no_answer');
      const said = advanced ? done.note.tech : done.note.plain;
      const { changeId } = done;
      if (changeId) offerUndo(said, () => undoChange(changeId));
      else toast(said);
      markStale('loops'); // the card says 'Chosen' at once
    } catch (x) {
      setRefused({ at: place, why: bothWords(x) });
      if (!rereadIfUnanswered(x)) read.reload();
    }
  });

  const mark = (place: number, as: Mark) => {
    const next = [...marks];
    next[place] = next[place] === as ? undefined : as;
    setMarked({ of: drawn, marks: next });
  };
  const places = (as: Mark) => looks!.looks.flatMap((_, i) => (marks[i] === as ? [i] : []));

  // The server takes no request here, so nothing is offered. A refused press is still said.
  if (looks && !looks.can_draw && looks.state === 'none' && !refused) return null;

  // A card's refusal is shown in the card; when the cards are gone it is still said.
  const inCard = state === 'done' && typeof refused?.at === 'number';

  return (
    <section aria-labelledby="choose-look" className="box space-y-3 p-5">
      <h2 id="choose-look" ref={heading} tabIndex={-1} className="text-lg">Choose a look</h2>
      {!looks && read.state === 'error' && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status">The example screens could not be loaded. {read.problem && <Said {...read.problem} />}</p>
          <Button onClick={read.reload}>Load again</Button>
        </div>
      )}
      {state === 'none' && looks!.can_draw && (
        <div className="space-y-2">
          <p>See three example screens for your idea. Nothing is built or started.</p>
          <Button {...sends} onClick={() => draw({})}>Draw three examples</Button>
        </div>
      )}
      {state === 'waiting' && (
        <div className="flex flex-wrap items-center gap-3">
          <div role="status">{looks!.wait && <Words t={looks!.wait} />}</div>
          <Button {...sends} onClick={() => draw({})}>Ask again</Button>
          {backButton}
        </div>
      )}
      {state === 'drawing' && (
        <div className="space-y-2">
          <p role="status">Drawing the examples</p>
          <p>A computer is drawing three screens from your summary. This takes at most {LOOKS_MAX_SECONDS / 60} minutes. You can leave this page and come back.</p>
        </div>
      )}
      {state === 'failed' && (
        <div className="space-y-2">
          <div role="status">{looks!.failure && <Words t={looks!.failure} />}</div>
          <div className="flex flex-wrap items-center gap-2">
            <Button {...sends} onClick={() => draw({})}>Try again</Button>
            {backButton}
          </div>
        </div>
      )}
      {state === 'done' && (
        <>
          <ul className="flex flex-wrap gap-3">
            {looks!.looks.map(({ name, line, html, css }, i) => (
              <li key={i} className={cx('box flex min-w-0 max-w-[26rem] flex-1 basis-72 flex-col gap-2 p-3', looks!.chosen === i && 'outline-2 outline-fg')}>
                <h3 className="font-medium [overflow-wrap:anywhere]">{name}</h3>
                <p className="grow [overflow-wrap:anywhere]">{line}</p>
                <LockedFrame title={`Example: ${name}`} html={html} css={css} className="h-[520px] w-full max-w-[390px]" />
                <div className="flex flex-wrap items-center gap-2">
                  {([['liked', 'I like this'], ['disliked', 'Not for me']] as const).map(([as, label]) => (
                    <Button key={as} aria-label={`${label}: ${name}`} aria-pressed={marks[i] === as} className={marks[i] === as ? PRESSED : undefined}
                      onClick={() => mark(i, as)}>{label}</Button>
                  ))}
                  {looks!.chosen === i
                    ? <p ref={chosenMark} tabIndex={-1} className="flex min-h-target items-center px-4 font-semibold">Chosen</p>
                    : <Button {...sends} ref={(el) => { chooseButtons.current[i] = el; }} aria-label={`Choose this look: ${name}`} onClick={() => choose(i, i, () => chosenMark.current)}>Choose this look</Button>}
                  {looks!.chosen === i && <Button {...sends} aria-label={`Take back: ${name}`} onClick={() => choose(i, null, () => chooseButtons.current[i] ?? null)}>Take back</Button>}
                </div>
                {inCard && refused!.at === i && <Refusal why={refused!.why} />}
              </li>
            ))}
          </ul>
          <p className="text-sm text-mut">These are only pictures of an idea. Buttons in them do nothing yet.</p>
          <Field label="What should be different?" hint={`Optional, at most ${MAX_LOOK_NOTE} characters.`}>
            {(c) => <textarea {...c} rows={2} maxLength={MAX_LOOK_NOTE} className="min-h-target w-full rounded-ui border border-field bg-panel px-3 py-2" value={note} onChange={(e) => setNote(e.target.value)} />}
          </Field>
          <Button {...sends} onClick={() => draw({ opinion: { liked: places('liked'), disliked: places('disliked'), note } })}>Draw three others</Button>
        </>
      )}
      {refused && !inCard && <Refusal why={refused.why} line={refused.at === 'back' ? alertLine : undefined} />}
      {(state === 'done' || (state === 'failed' && failedCostSaid(looks!.cost_usd, looks!.cost_partial))) && <p>{costLine(looks!.cost_usd, looks!.cost_partial)}</p>}
      {(state === 'done' || state === 'failed') && <CoversAll cost={looks!.cost_usd} partial={looks!.cost_partial} words="This covers every drawing so far." />}
      {busy && <Saving id={savingId} />}
    </section>
  );
}
