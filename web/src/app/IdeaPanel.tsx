// "+ Idea": one input, reachable from every screen. UX: answer within 400 ms, and what the system says back is exact
// (Doherty, Postel). It never pretends: while the server cannot take ideas yet it says so.
import { useEffect, useRef, useState } from 'react';
import { Button } from '../components/Button.tsx';
import { Field } from '../components/Field.tsx';
import { SidePanel } from '../components/SidePanel.tsx';
import { Said } from '../components/Words.tsx';
import type { FeedbackChoices } from '../../../shared/feedback.ts';
import type { Words } from '../../../shared/api.ts';
import { words } from '../../../shared/words.ts';
import { ApiError, api, bothWords } from '../lib/api.ts';
import { ideaDraft, useDraft, useSend, type Sentence } from '../lib/drafts.ts';
import { useMode } from '../lib/mode.ts';
import { useResource } from '../lib/resource.ts';
import { ALL_PROJECTS, useProjectChoices, useScope } from '../lib/scope.ts';
import { offerUndo, undoChange } from '../lib/undo.ts';

export const NOT_BUILT = 'This is not built yet.';
/** Shown when a reply carries no sentence of its own. */
export const IDEA_SAVED = words('idea_saved_shaping').plain;

/** What the Idea and Feedback panels choose from. When it cannot be read, each panel says so and offers 'Try again'; an idea can still be sent, to the project the select shows. */
export const CHOICES_URL = '/api/feedback/choices';

/** What to say about an accepted idea: the server's note, or the usual sentence when the reply has none. */
export const ideaSentence = (note?: Words): Sentence => ({ plain: note?.plain ?? IDEA_SAVED, tech: note?.tech });

/** Plain in Simple, technical in Advanced. A sentence without a technical wording is plain in both. */
export function SentenceText({ s }: { s: Sentence }) {
  const simple = useMode() === 'simple';
  return simple || !s.tech ? <>{s.plain}</> : <span className="mono">{s.tech}</span>;
}

export function IdeaPanel({ onClose }: { onClose: () => void }) {
  const { data: choices, error, refreshing, reload } = useResource<FeedbackChoices>(CHOICES_URL, ['plan']);
  // The select starts on the top bar's choice and follows it until the person picks one here (Jakob's Law). A project
  // the panel's list does not hold is offered by the name the top bar knows; one nobody can name shows "All projects".
  // What is sent is always what the select shows.
  const [scope] = useScope();
  const { projects: named } = useProjectChoices();
  // What is typed and picked here is kept when the panel closes (lib/drafts.ts).
  const [draft, change] = useDraft(ideaDraft, () => setSaved(null));
  const { text, project: picked } = draft;
  const listed = choices?.projects ?? [];
  const offered = [...listed, ...named.filter((p) => (p.id === scope || p.id === picked) && !listed.some((l) => l.id === p.id))];
  const wanted = picked ?? scope;
  const project = offered.some((p) => p.id === wanted) ? wanted : ALL_PROJECTS;
  const select = useRef<HTMLSelectElement>(null);
  // A read after a failure keeps the failure and its button on screen, so the keyboard keeps its place when the list is
  // read again by itself. Only a press of "Try again" shows the loading line, and the button leaves: focus moves first.
  const [retrying, setRetrying] = useState(false);
  useEffect(() => { if (!refreshing) setRetrying(false); }, [refreshing]);
  const loading = !choices && (!error || retrying);
  const retry = () => { select.current?.focus(); setRetrying(true); reload(); };
  const [saved, setSaved] = useState<Sentence | null>(null); // the sentence after a send; null while the form shows
  // A send goes on when the panel closes, so the next panel shows it too, and why it failed (lib/drafts.ts).
  const { busy, problem, said, send: sendOnce } = useSend(ideaDraft);
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => area.current?.focus(), []); // after the panel has taken the keyboard
  const send = () => sendOnce(async () => {
    const sent = draft;
    const { reply, changeId } = await api.sendIdea({ text: text.trim(), project: project === ALL_PROJECTS ? undefined : project });
    ideaDraft.sent(sent);
    const sentence = ideaSentence(reply.note);
    setSaved(sentence);
    // Undo takes the idea back and puts the form back with what was written, to change or send again.
    if (changeId) offerUndo('Idea added.', async () => { await undoChange(changeId); ideaDraft.restore(sent); }, 'Idea taken back.');
    return sentence;
  }, (x) => (x instanceof ApiError && x.status === 404 ? { plain: NOT_BUILT, tech: NOT_BUILT } : bothWords(x)));
  return (
    <SidePanel title="Idea" onClose={onClose}>
      {said && !saved && <p role="status" className="mb-4"><SentenceText s={said} /></p>}
      {saved ? (
        <div className="space-y-4">
          <p role="status"><SentenceText s={saved} /></p>
          <Button variant="plain" onClick={onClose}>Close</Button>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (text.trim()) void send(); }}>
          <Field label="What should be built or fixed?" error={problem && <Said {...problem} />}>
            {(c) => <textarea {...c} ref={area} value={text} onChange={(e) => change({ text: e.target.value })} />}
          </Field>
          <Field label="Project">
            {(c) => (
              <>
                <select {...c} ref={select} value={project} onChange={(e) => change({ project: e.target.value })}>
                  <option value={ALL_PROJECTS}>All projects</option>
                  {offered.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
                {loading && <p role="status" className="text-sm text-mut">Loading the projects</p>}
                {!choices && !loading && (
                  <div className="space-y-1">
                    <p role="alert" className="text-sm text-mut">The list of projects could not be read.</p>
                    <Button variant="plain" onClick={retry}>Try again</Button>
                  </div>
                )}
              </>
            )}
          </Field>
          <Button type="submit" variant="filled" disabled={busy || !text.trim()}>{busy ? 'Adding…' : 'Add'}</Button>
        </form>
      )}
    </SidePanel>
  );
}
