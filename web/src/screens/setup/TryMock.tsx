// "Try the mock" on Add a project (PRODUCT.md "From idea to a working app", step 3): the chosen look as screens to click
// through, in a locked frame, and Keep or Remove for each thing the AI added. The owner sees the idea working before anything
// is built (UX: Peak-End Rule), and what is left to decide stays marked until they do (Zeigarnik Effect). A wait says what it
// is (Doherty), and a choice is saved at once with Undo (Flow). After a choice on a part the frame opens on its screen, so
// the change is seen where the owner was looking.
import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { openedAt } from '../../../../shared/locked-mock.ts';
import { MOCK_MAX_SECONDS } from '../../../../shared/mock.ts';
import type { MockState } from '../../../../shared/mock.ts';
import { Button } from '../../components/Button.tsx';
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
import { costLine, CoversAll, failedCostSaid } from './ChooseLook.tsx';

/** What POST /api/projects/:id/mock/parts answers (server/routes/project-mock.ts). */
interface Chosen { changeId: string | null; note: { tech: string; plain: string } }
/** A refused press: `at` is the key of the row whose button it was, or null for the buttons that make the mock or go back. */
interface Refused { at: string | null; why: ReturnType<typeof bothWords> }

const PRESSED = 'underline decoration-2 underline-offset-8';
const CHOICES = [[true, 'Keep'], [false, 'Remove']] as const;
/** The key of an entry of earlier mocks. No part id holds a ":", so it never meets the key of an added part. */
const earlierKey = (n: number) => `earlier:${n}`;

/**
 * The server sends the mock as a whole page, and LockedFrame takes what is inside one: the last styles of its head and what
 * its body holds. Neither can hold a "<" that would end it early (shared/locked-page.ts), so the frame builds the same page
 * again and checks it once more. Text that is not such a page goes in as it is, and the frame then says it cannot show it.
 */
function partOf(page: string): { html: string; css: string } {
  const found = /<style>([^<]*)<\/style>\n<\/head>\n<body>\n([\s\S]*)\n<\/body>\n<\/html>$/.exec(page);
  return found ? { css: found[1]!, html: found[2]! } : { html: page, css: '' };
}

/** One thing the owner keeps or removes, in either list. `choose` gets null when the pressed button is pressed again. */
function ChoiceRow({ text, screen, kept, choose, refusal, sends }: {
  text: string; screen?: ReactNode; kept: boolean | null; choose: (kept: boolean | null) => void; refusal: ReactNode;
  sends: ReturnType<typeof offWhile>;
}) {
  return (
    <li className="box space-y-2 p-3">
      <p className="[overflow-wrap:anywhere]">{text}</p>
      {screen}
      <div className="flex flex-wrap items-center gap-2">
        {CHOICES.map(([value, label]) => (
          <Button key={label} {...sends} aria-label={`${label}: ${text}`} aria-pressed={kept === value} className={cx(sends.className, kept === value && PRESSED)}
            onClick={() => choose(kept === value ? null : value)}>{label}</Button>
        ))}
      </div>
      {refusal}
    </li>
  );
}

export function TryMock({ draftId }: { draftId: string }) {
  const path = `/projects/${encodeURIComponent(draftId)}/mock`;
  const read = useResource<MockState>(`/api${path}`, ['loops', 'machines']);
  const advanced = useMode() === 'advanced';
  const [busy, once] = useOnce(); // one request at a time: the buttons that send one are off while it is on its way
  const savingId = useId();
  const sends = offWhile(busy, savingId);
  const [refused, setRefused] = useState<Refused | null>(null);
  // What the last request for a mock was answered with, shown until it has been read again.
  const [sent, setSent] = useState<{ mock: MockState; over: MockState | undefined } | null>(null);
  const latest = useRef(read.data);
  latest.current = read.data;
  // The screen the frame opens on, for the mock whose screens are `of`. Choices change only that mock's styles.
  const [opened, setOpened] = useState<{ screen: string; of: string } | null>(null);
  const screensNow = useRef<string | undefined>(undefined);
  const openOn = (screen: string | undefined) => {
    if (screen !== undefined && screensNow.current !== undefined) setOpened({ screen, of: screensNow.current });
  };

  const mock = sent && sent.over === read.data ? sent.mock : read.data;
  const state = mock?.state;
  const canMake = mock?.can_make;
  const shown = state === 'done' && mock!.page !== null ? partOf(mock!.page) : null;
  screensNow.current = shown?.html;
  // Another mock opens on its first screen, also when this one comes back later.
  useEffect(() => { if (opened && opened.of !== shown?.html) setOpened(null); }, [opened, shown?.html]);

  const heading = useRef<HTMLHeadingElement>(null);
  const alertLine = useRef<HTMLParagraphElement>(null);

  const keep = useHandOver();
  // A refusal takes the keyboard. It keeps it if the line moves because what was refused is no longer there.
  useEffect(() => {
    if (!refused) return;
    alertLine.current?.focus();
    keep(() => alertLine.current);
  }, [refused]);

  // A refusal is old news once the mock that was waited for is here, or a look is chosen again.
  const waited = useRef(false);
  useEffect(() => {
    if (state === 'waiting' || state === 'making') { waited.current = true; return; }
    if (!waited.current || state === undefined || state === 'none') return;
    waited.current = false;
    setRefused(null);
  }, [state]);
  useEffect(() => { if (canMake) setRefused(null); }, [canMake]);

  const make = () => once(async () => {
    setRefused(null);
    keep(() => heading.current);
    try {
      const reply = await req<MockState>('POST', path, {}, 'action_no_answer');
      waited.current = true;
      setSent({ mock: reply, over: latest.current });
    } catch (x) {
      setRefused({ at: null, why: bothWords(x) });
      if (!rereadIfUnanswered(x)) read.reload();
    }
  });

  // Back to the finished mock from before. Nothing new is made.
  const goBack = () => once(async () => {
    setRefused(null);
    keep(() => heading.current);
    try {
      const reply = await req<MockState>('POST', `${path}/back`, undefined, 'action_no_answer');
      setSent({ mock: reply, over: latest.current });
      markStale('loops'); // the promises come back too
    } catch (x) {
      setRefused({ at: null, why: bothWords(x) });
      if (!rereadIfUnanswered(x)) read.reload();
    }
  });

  // Saves one choice. `at` is the key of the pressed row, and `after` runs once it is saved and again after its Undo.
  const save = (at: string, body: { part: string } | { earlier: number }, kept: boolean | null, after?: () => void) => once(async () => {
    setRefused(null);
    keep(() => heading.current);
    try {
      const done = await req<Chosen>('POST', `${path}/parts`, { ...body, kept }, 'action_no_answer');
      after?.();
      const said = advanced ? done.note.tech : done.note.plain;
      const { changeId } = done;
      if (changeId) offerUndo(said, async () => { await undoChange(changeId); after?.(); });
      else toast(said);
      markStale('loops'); // the frame and the pressed button, at once
    } catch (x) {
      setRefused({ at, why: bothWords(x) });
      if (!rereadIfUnanswered(x)) read.reload();
    }
  });

  // Nothing is offered until a look is chosen. A refused press is still said when the look has gone meanwhile.
  if (mock ? !mock.can_make && !refused : read.state !== 'error') return null;

  const offered = mock?.can_make ? state : undefined;
  const added = offered === 'done' ? mock!.added : [];
  const earlier = offered === 'done' ? mock!.earlier ?? [] : [];
  const inRow = added.some((a) => a.part === refused?.at) || earlier.some((e) => earlierKey(e.n) === refused?.at);
  const backButton = mock?.back && <Button {...sends} onClick={goBack}>Go back to the last mock</Button>;
  const refusal = refused && <p ref={alertLine} role="alert" tabIndex={-1} className="text-bad"><Said {...refused.why} /></p>;

  return (
    <section aria-labelledby="try-mock" className="box space-y-3 p-5">
      <h2 id="try-mock" ref={heading} tabIndex={-1} className="text-lg">Try the mock</h2>
      {!mock && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status">The mock could not be loaded. {read.problem && <Said {...read.problem} />}</p>
          <Button onClick={read.reload}>Load again</Button>
        </div>
      )}
      {offered === 'none' && (
        <div className="space-y-2">
          <p>See your idea as screens you can click. Nothing is built or started.</p>
          <Button {...sends} onClick={make}>Make the mock</Button>
        </div>
      )}
      {offered === 'waiting' && (
        <div className="flex flex-wrap items-center gap-3">
          <div role="status">{mock!.wait && <Words t={mock!.wait} />}</div>
          <Button {...sends} onClick={make}>Ask again</Button>
          {backButton}
        </div>
      )}
      {offered === 'making' && (
        <div className="space-y-2">
          <p role="status">Making the mock</p>
          <p>A computer is making screens you can click, in the look you chose. This takes at most {MOCK_MAX_SECONDS / 60} minutes. You can leave this page and come back.</p>
        </div>
      )}
      {offered === 'failed' && (
        <div className="space-y-2">
          <div role="status">{mock!.failure && <Words t={mock!.failure} />}</div>
          <div className="flex flex-wrap items-center gap-2">
            <Button {...sends} onClick={make}>Try again</Button>
            {backButton}
          </div>
        </div>
      )}
      {offered === 'failed' && failedCostSaid(mock!.cost_usd, mock!.cost_partial) && <p>{costLine(mock!.cost_usd, mock!.cost_partial)}</p>}
      {offered === 'failed' && <CoversAll cost={mock!.cost_usd} partial={mock!.cost_partial} />}
      {offered === 'done' && shown && (
        <div className="space-y-2">
          <LockedFrame title="Mock of your idea" css={shown.css} html={opened?.of === shown.html ? openedAt(shown.html, opened.screen) : shown.html}
            className="h-[640px] w-full" />
          <p className="text-sm text-mut">Click through it. Nothing here is real yet.</p>
          <Button {...sends} onClick={make}>Make it again</Button>
          <p>{costLine(mock!.cost_usd, mock!.cost_partial)}</p>
          <CoversAll cost={mock!.cost_usd} partial={mock!.cost_partial} />
        </div>
      )}
      {!inRow && refusal}
      {offered === 'done' && (added.length === 0 ? <p>Everything here is what you asked for.</p> : (
        <div className="space-y-2">
          <h3 className="font-medium">You didn't ask for this</h3>
          <ul className="space-y-2">
            {added.map(({ screen, part, text, kept }) => (
              <ChoiceRow key={part} sends={sends} text={text} kept={kept} refusal={refused?.at === part && refusal}
                screen={<p className="text-sm text-mut [overflow-wrap:anywhere]">Screen: {mock!.screens.find((s) => s.id === screen)?.title}</p>}
                choose={(next) => save(part, { part }, next, () => openOn(screen))} />
            ))}
          </ul>
        </div>
      ))}
      {earlier.length > 0 && (
        <div className="space-y-2">
          <h3 className="font-medium">What you chose before</h3>
          <p className="text-sm text-mut">A change here shows after you press "Make it again".</p>
          <ul className="space-y-2">
            {earlier.map(({ n, text, kept }) => (
              <ChoiceRow key={earlierKey(n)} sends={sends} text={text} kept={kept} refusal={refused?.at === earlierKey(n) && refusal}
                choose={(next) => save(earlierKey(n), { earlier: n }, next)} />
            ))}
          </ul>
        </div>
      )}
      {busy && <Saving id={savingId} />}
    </section>
  );
}
