// The first line of Now: what merged today and how many things wait for the owner (visibility of system status),
// counted for the project chosen in the top bar, as the list under it is.
// Until the open questions have been read it shows only the merged part, never a made-up zero.
import type { BoardCard } from '../../../../shared/board.ts';
import { questionsInScope } from '../../../../shared/questions.ts';
import type { OpenQuestion } from '../../../../shared/questions.ts';
import { mergedLine, todayLine } from '../../../../shared/today-line.ts';
import { useResource } from '../../lib/resource.ts';
import { useScope } from '../../lib/scope.ts';

const QUESTION_TOPICS = ['questions', 'tasks'] as const;

export function TodayLine({ cards, since }: { cards: readonly BoardCard[]; since: number }) {
  const { data } = useResource<{ questions: OpenQuestion[] }>('/api/questions', QUESTION_TOPICS);
  const [scope] = useScope();
  return <p>{data ? todayLine(cards, questionsInScope(data.questions, scope).shown.length, since) : mergedLine(cards, since)}</p>;
}
