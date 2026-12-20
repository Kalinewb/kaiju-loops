// "+ Idea": one input, reachable from every screen. UX: answer within 400 ms, and what the system says back is exact
// (Doherty, Postel). It never pretends: while the server cannot take ideas yet it says so.
import { useEffect, useRef, useState } from 'react';
import { Button } from '../components/Button.tsx';
import { Field } from '../components/Field.tsx';
import { SidePanel } from '../components/SidePanel.tsx';
import type { FeedbackChoices } from '../../../shared/feedback.ts';
import { ApiError, api } from '../lib/api.ts';
import { useResource } from '../lib/resource.ts';
import { offerUndo, undoChange } from '../lib/undo.ts';
import { useOnce } from '../lib/ui.ts';

export const NOT_BUILT = 'This is not built yet.';
export const IDEA_SAVED = 'Saved. The product manager is shaping it: it gets a size, a risk level and its checks, then joins the queue.';

/** What the Idea and Feedback panels choose from. Not readable (a server that does not offer it yet): the panels offer what they always did. */
export const CHOICES_URL = '/api/feedback/choices';

export function IdeaPanel({ onClose }: { onClose: () => void }) {
  const { data: choices } = useResource<FeedbackChoices>(CHOICES_URL, ['plan']);
  const [text, setText] = useState(''); const [project, setProject] = useState('all');
  const [problem, setProblem] = useState(''); const [saved, setSaved] = useState(false);
  const [busy, once] = useOnce();
  const area = useRef<HTMLTextAreaElement>(null);
  useEffect(() => area.current?.focus(), []); // after the panel has taken the keyboard
  const send = () => once(async () => {
    setProblem('');
    try {
      const { changeId } = await api.sendIdea({ text: text.trim(), project: project === 'all' ? undefined : project });
      setSaved(true);
      // Undo takes the idea back and puts the form back with what was written, to change or send again.
      if (changeId) offerUndo('Idea added.', async () => { await undoChange(changeId); setSaved(false); }, 'Idea taken back.');
    }
    catch (x) { setProblem(x instanceof ApiError && x.status === 404 ? NOT_BUILT : (x as Error).message); }
  });
  return (
    <SidePanel title="Idea" onClose={onClose}>
      {saved ? (
        <div className="space-y-4">
          <p role="status">{IDEA_SAVED}</p>
          <Button variant="plain" onClick={onClose}>Close</Button>
        </div>
      ) : (
        <form className="space-y-4" onSubmit={(e) => { e.preventDefault(); if (text.trim()) void send(); }}>
          <Field label="What should be built or fixed?" error={problem}>
            {(c) => <textarea {...c} ref={area} value={text} onChange={(e) => setText(e.target.value)} />}
          </Field>
          <Field label="Project">
            {(c) => (
              <select {...c} value={project} onChange={(e) => setProject(e.target.value)}>
                <option value="all">All projects</option>
                {choices?.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            )}
          </Field>
          <Button type="submit" variant="filled" disabled={busy || !text.trim()}>{busy ? 'Adding…' : 'Add'}</Button>
        </form>
      )}
    </SidePanel>
  );
}
