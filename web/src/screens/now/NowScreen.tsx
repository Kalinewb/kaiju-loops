// Now: is it working, what is stuck, what needs me. Until a project exists it says so, and offers the one next step.
// UX: what is broken comes first, then what needs the owner (Von Restorff: a column beside the board, above it on a narrow
// screen) and a board that flows left to right (Jakob's Law), the figures and the team's moves.
import type { NowAnswer } from '../../../../shared/now.ts';
import type { OpenQuestion } from '../../../../shared/questions.ts';
import { LinkButton } from '../../components/Button.tsx';
import { Button } from '../../components/Button.tsx';
import { EmptyState } from '../../components/EmptyState.tsx';
import { LoadState } from '../../components/LoadState.tsx';
import { req } from '../../lib/api.ts';
import { clock, updateNow, useLive, useUpdated } from '../../lib/live.ts';
import { useResource } from '../../lib/resource.ts';
import { toast } from '../../lib/toast.ts';
import { useOnce } from '../../lib/ui.ts';
import { offerUndo, undoChange } from '../../lib/undo.ts';
import { Page } from '../Page.tsx';
import { Ask } from './Ask.tsx';
import { Board } from './Board.tsx';
import { NeedsYou } from './NeedsYou.tsx';
import { Figures, RedLine, TeamMoves } from './Status.tsx';

const TOPICS = ['tasks', 'events', 'loops', 'machines', 'questions'] as const;
const QUESTION_TOPICS = ['questions', 'tasks'] as const;
// The card's detail panel is a later task; until then a press changes nothing.
const openNothing = () => {};

/** E-ink only: nothing refreshes by itself, so the screen says when it last did and offers "Update now". */
function UpdatedLine() {
  const at = useUpdated();
  return <p className="figures flex flex-wrap items-center gap-2">Updated {clock(at)} · <Button variant="plain" onClick={() => { void updateNow(); }}>Update now</Button></p>;
}

function NoProject() {
  return (
    <EmptyState title="No project yet." action={<LinkButton variant="filled" to="/setup">Add a project</LinkButton>}>
      Add a project and a team starts on it. What is stuck and what needs you will show here.
    </EmptyState>
  );
}

/** The open questions, answered or dismissed at once: each change offers Undo, and a refusal says why. */
function Questions() {
  const { data, error, reload } = useResource<{ questions: OpenQuestion[] }>('/api/questions', QUESTION_TOPICS);
  const [, once] = useOnce();

  const send = (path: string, body: unknown, done: string) => once(async () => {
    try {
      const { changeId } = await req<{ changeId: string }>('POST', `/questions/${path}`, body);
      offerUndo(done, () => undoChange(changeId));
    } catch (x) {
      toast((x as Error).message, { tone: 'bad' });
      reload(); // Refused: what is on screen may be out of date.
    }
  });

  return (
    <div className="min-w-0 space-y-2">
      {(error || !data) && <LoadState error={error} onRetry={reload} />}
      {data && (
        <NeedsYou questions={data.questions}
          onAnswer={(id, choice) => { void send(`${encodeURIComponent(id)}/answer`, { choice }, `Answered: ${choice}.`); }}
          onDismiss={(id) => { void send(`${encodeURIComponent(id)}/dismiss`, {}, 'Question dismissed.'); }} />
      )}
    </div>
  );
}

export function NowScreen() {
  const live = useLive();
  // Asked anew on each draw, so a screen left open overnight moves on to the new day.
  const since = new Date().setHours(0, 0, 0, 0);
  const { data, error, reload } = useResource<NowAnswer>(`/api/now?since=${since}`, TOPICS);
  return (
    <Page title="Now">
      {live === 'manual' && <UpdatedLine />}
      {/* When only the latest read failed, what was read before stays on screen under the reason. */}
      {(error || !data) && <LoadState error={error} onRetry={reload} />}
      {data && (data.projects === 0 ? <NoProject /> : (
        <>
          <RedLine red={data.red} />
          <div className="grid items-start gap-4 wide:grid-cols-[18.75rem_minmax(0,1fr)]">
            <div className="min-w-0 space-y-4">
              <Questions />
              <Ask since={since} />
            </div>
            <Board cards={data.cards} onOpen={openNothing} since={since} />
          </div>
          <Figures figures={data.figures} />
          <TeamMoves moves={data.moves} since={since} />
        </>
      ))}
    </Page>
  );
}
