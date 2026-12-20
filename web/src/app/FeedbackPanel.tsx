// "Feedback": send what is good or bad, and about what. UX: few choices, words never colour alone; no fake success while
// the server cannot take it yet.
import { useEffect, useId, useState } from 'react';
import { Button } from '../components/Button.tsx';
import { Field } from '../components/Field.tsx';
import { SelectCard } from '../components/SelectCard.tsx';
import { SidePanel } from '../components/SidePanel.tsx';
import { ApiError, api } from '../lib/api.ts';
import { useOnce } from '../lib/ui.ts';
import { NOT_BUILT } from './IdeaPanel.tsx';

type Verdict = 'good' | 'bad';
type About = 'last' | 'task' | 'screen';
const SAVED: Record<Verdict, string> = {
  good: 'Saved as a lesson: the team keeps doing this.',
  bad: 'Saved. The product manager turns it into a task or a rule, and tells you which.',
};
/** The server replies with the outcome text; until it says one, the design's own words. */
const outcome = (reply: unknown, verdict: Verdict) => {
  const r = reply as { outcome?: unknown; text?: unknown } | null;
  return typeof r?.outcome === 'string' ? r.outcome : typeof r?.text === 'string' ? r.text : SAVED[verdict];
};

export function FeedbackPanel({ onClose }: { onClose: () => void }) {
  const verdictName = useId(); const aboutName = useId();
  const [verdict, setVerdict] = useState<Verdict | null>(null);
  const [about, setAbout] = useState<About>('last');
  const [picked, setPicked] = useState(''); const [picking, setPicking] = useState(false);
  const [note, setNote] = useState('');
  const [problem, setProblem] = useState(''); const [reply, setReply] = useState('');
  const [busy, once] = useOnce();

  // "Pick it on the screen": the next click on the page names what was meant. A click inside the panel is not a pick.
  useEffect(() => {
    if (!picking) return;
    const h = (e: MouseEvent) => {
      const el = e.target as Element | null;
      if (el?.closest?.('[role="dialog"]')) return;
      const name = el?.closest?.('[data-pick]')?.getAttribute('data-pick');
      e.preventDefault(); e.stopPropagation();
      setPicked(name ?? 'the page'); setPicking(false);
    };
    document.addEventListener('click', h, true); return () => document.removeEventListener('click', h, true);
  }, [picking]);

  const ready = verdict !== null && (about !== 'screen' || picked !== '');
  const send = () => once(async () => {
    if (!verdict) return;
    setProblem('');
    try {
      const r = await api.sendFeedback({ verdict, about: about === 'screen' ? { kind: about, name: picked } : { kind: about }, note: note.trim() || undefined });
      setReply(outcome(r, verdict));
    } catch (x) { setProblem(x instanceof ApiError && x.status === 404 ? NOT_BUILT : (x as Error).message); }
  });

  return (
    <SidePanel title="Tell the team" onClose={onClose} scrim={!picking}>
      {reply ? (
        <div className="space-y-4"><p role="status">{reply}</p><Button variant="plain" onClick={onClose}>Close</Button></div>
      ) : (
        <form className="space-y-5" onSubmit={(e) => { e.preventDefault(); if (ready) void send(); }}>
          <fieldset className="m-0 grid min-w-0 grid-cols-2 gap-2 border-0 p-0">
            <legend className="sr-only">Is it good or bad?</legend>
            <SelectCard name={verdictName} value="good" checked={verdict === 'good'} onSelect={() => setVerdict('good')} title="Good: keep doing this" />
            <SelectCard name={verdictName} value="bad" checked={verdict === 'bad'} onSelect={() => setVerdict('bad')} title="Bad: change this" />
          </fieldset>
          <fieldset className="m-0 min-w-0 space-y-1 border-0 p-0">
            <legend className="mb-1 font-medium">About</legend>
            <label className="flex min-h-target items-center gap-3"><input type="radio" name={aboutName} checked={about === 'last'} onChange={() => setAbout('last')} />The last change</label>
            {about === 'last' && <p className="pl-8 text-mut">Nothing has merged yet.</p>}
            <label className="flex min-h-target items-center gap-3"><input type="radio" name={aboutName} checked={about === 'task'} onChange={() => setAbout('task')} />A task I pick</label>
            {about === 'task' && <select aria-label="Task" disabled className="ml-8 w-auto"><option>No tasks yet</option></select>}
            <label className="flex min-h-target items-center gap-3"><input type="radio" name={aboutName} checked={about === 'screen'} onChange={() => setAbout('screen')} />Something on the screen</label>
            {about === 'screen' && (
              <div className="space-y-1 pl-8">
                <Button variant="plain" onClick={() => setPicking(!picking)}>{picking ? 'Cancel picking' : 'Pick it on the screen'}</Button>
                <p className="text-mut" role="status">{picking ? 'Click what you mean on the screen.' : picked ? `Picked: ${picked}` : 'Nothing picked yet.'}</p>
              </div>
            )}
          </fieldset>
          <Field label="Say more (optional)">{(c) => <input {...c} type="text" value={note} onChange={(e) => setNote(e.target.value)} />}</Field>
          {problem && <p role="alert" className="text-bad">{problem}</p>}
          <Button type="submit" variant="filled" disabled={busy || !ready}>{busy ? 'Sending…' : 'Send'}</Button>
          {!verdict && <p className="text-sm text-mut">Choose Good or Bad first.</p>}
        </form>
      )}
    </SidePanel>
  );
}
