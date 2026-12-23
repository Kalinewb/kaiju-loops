// "Try the mock" on Add a project (PRODUCT.md "From idea to a working app", step 3): the chosen look as screens to click
// through, in a locked frame, and Keep or Remove for each thing the AI added. The owner sees the idea working before anything
// is built (UX: Peak-End Rule), and what is left to decide stays marked until they do (Zeigarnik Effect). A wait says what it
// is (Doherty), and a choice is saved at once with Undo (Flow).
import { useEffect, useRef, useState } from 'react';
import { MOCK_MAX_SECONDS } from '../../../../shared/mock.ts';
import type { MockState } from '../../../../shared/mock.ts';
import { Button } from '../../components/Button.tsx';
import { LockedFrame } from '../../components/LockedFrame.tsx';
import { Said, Words } from '../../components/Words.tsx';
import { bothWords, req } from '../../lib/api.ts';
import { useMode } from '../../lib/mode.ts';
import { markStale, useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';

/** What POST /api/projects/:id/mock/parts answers (server/routes/project-mock.ts). */
interface Chosen { changeId: string | null; note: { tech: string; plain: string } }
/** A refused press: `at` is the added part whose button it was, or null for the button that makes the mock. */
interface Refused { at: string | null; why: ReturnType<typeof bothWords> }

const PRESSED = 'underline decoration-2 underline-offset-8';
const CHOICES = [[true, 'Keep'], [false, 'Remove']] as const;

/**
 * The server sends the mock as a whole page, and LockedFrame takes what is inside one: the last styles of its head and what
 * its body holds. Neither can hold a "<" that would end it early (shared/locked-page.ts), so the frame builds the same page
 * again and checks it once more. Text that is not such a page goes in as it is, and the frame then says it cannot show it.
 */
function partOf(page: string): { html: string; css: string } {
  const found = /<style>([^<]*)<\/style>\n<\/head>\n<body>\n([\s\S]*)\n<\/body>\n<\/html>$/.exec(page);
  return found ? { css: found[1]!, html: found[2]! } : { html: page, css: '' };
}

export function TryMock({ draftId }: { draftId: string }) {
  const path = `/projects/${encodeURIComponent(draftId)}/mock`;
  const read = useResource<MockState>(`/api${path}`, ['loops', 'machines']);
  const advanced = useMode() === 'advanced';
  const [, once] = useOnce();
  const [refused, setRefused] = useState<Refused | null>(null);
  // What the last request for a mock was answered with, shown until it has been read again.
  const [sent, setSent] = useState<{ mock: MockState; over: MockState | undefined } | null>(null);
  const latest = useRef(read.data);
  latest.current = read.data;

  const mock = sent && sent.over === read.data ? sent.mock : read.data;
  const state = mock?.state;
  const canMake = mock?.can_make;

  const heading = useRef<HTMLHeadingElement>(null);
  const alertLine = useRef<HTMLParagraphElement>(null);

  // What has the keyboard may be taken off the page by an answer, so the keyboard is then handed on.
  const held = useRef<{ node: Element; to: () => HTMLElement | null } | null>(null);
  const keep = (to: () => HTMLElement | null) => { held.current = document.activeElement ? { node: document.activeElement, to } : null; };
  useEffect(() => {
    const h = held.current;
    if (!h || h.node.isConnected) return;
    held.current = null;
    const at = document.activeElement;
    if (!at || at === document.body || at === h.node) h.to()?.focus();
  });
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
      const reply = await req<MockState>('POST', path, {});
      waited.current = true;
      setSent({ mock: reply, over: latest.current });
    } catch (x) {
      setRefused({ at: null, why: bothWords(x) });
      read.reload();
    }
  });

  const choose = (part: string, kept: boolean | null) => once(async () => {
    setRefused(null);
    keep(() => heading.current);
    try {
      const done = await req<Chosen>('POST', `${path}/parts`, { part, kept });
      const said = advanced ? done.note.tech : done.note.plain;
      const { changeId } = done;
      if (changeId) offerUndo(said, () => undoChange(changeId));
      else toast(said);
      markStale('loops'); // the frame and the pressed button, at once
    } catch (x) {
      setRefused({ at: part, why: bothWords(x) });
      read.reload();
    }
  });

  // Nothing is offered until a look is chosen. A refused press is still said when the look has gone meanwhile.
  if (mock ? !mock.can_make && !refused : read.state !== 'error') return null;

  const offered = mock?.can_make ? state : undefined;
  const added = offered === 'done' ? mock!.added : [];
  const inRow = added.some((a) => a.part === refused?.at);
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
          <Button onClick={make}>Make the mock</Button>
        </div>
      )}
      {offered === 'waiting' && (
        <div className="flex flex-wrap items-center gap-3">
          <div role="status">{mock!.wait && <Words t={mock!.wait} />}</div>
          <Button onClick={make}>Ask again</Button>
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
          <Button onClick={make}>Try again</Button>
        </div>
      )}
      {offered === 'done' && mock!.page !== null && (
        <div className="space-y-2">
          <LockedFrame title="Mock of your idea" {...partOf(mock!.page)} className="h-[640px] w-full" />
          <p className="text-sm text-mut">Click through it. Nothing here is real yet.</p>
          <Button onClick={make}>Make it again</Button>
        </div>
      )}
      {!inRow && refusal}
      {offered === 'done' && (added.length === 0 ? <p>Everything here is what you asked for.</p> : (
        <div className="space-y-2">
          <h3 className="font-medium">You didn't ask for this</h3>
          <ul className="space-y-2">
            {added.map(({ screen, part, text, kept }) => (
              <li key={part} className="box space-y-2 p-3">
                <p className="[overflow-wrap:anywhere]">{text}</p>
                <p className="text-sm text-mut [overflow-wrap:anywhere]">Screen: {mock!.screens.find((s) => s.id === screen)?.title}</p>
                <div className="flex flex-wrap items-center gap-2">
                  {CHOICES.map(([value, label]) => (
                    <Button key={label} aria-label={`${label}: ${text}`} aria-pressed={kept === value} className={kept === value ? PRESSED : undefined}
                      onClick={() => choose(part, kept === value ? null : value)}>{label}</Button>
                  ))}
                </div>
                {refused?.at === part && refusal}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </section>
  );
}
