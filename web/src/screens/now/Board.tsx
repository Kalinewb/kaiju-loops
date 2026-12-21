// The board on Now: Ready, Building, Tests, Review and Merged today. UX: a column shows a handful of cards and "and N
// more" (Miller, Chunking), a board flows left to right (Jakob), and columns are regions (Common Region). E-ink has
// pages instead. A card is one button, so its words follow the mode here; "Show technical detail" belongs to the detail.
import { useId } from 'react';
import { PRIORITY_LETTER, boardColumns } from '../../../../shared/board.ts';
import type { BoardCard, BoardColumn } from '../../../../shared/board.ts';
import type { Words } from '../../../../shared/api.ts';
import type { Priority } from '../../../../shared/pick.ts';
import { Chip } from '../../components/Chip.tsx';
import type { Tone } from '../../components/Chip.tsx';
import { Paged } from '../../components/Paged.tsx';
import { useAppearance } from '../../lib/appearance.ts';
import { clock } from '../../lib/live.ts';
import { useMode } from '../../lib/mode.ts';

const PER_COLUMN = 4;
const TONE: Record<Priority, Tone> = { critical: 'bad', high: 'warn', medium: 'acc', low: 'neutral' };

const midnight = () => new Date().setHours(0, 0, 0, 0);

function Card({ card, onOpen }: { card: BoardCard; onOpen: (id: string) => void }) {
  const simple = useMode() === 'simple';
  const say = (w: Words) => (simple ? w.plain : <span className="mono">{w.tech}</span>);
  const { letter, word } = PRIORITY_LETTER[card.priority];
  return (
    <button type="button" onClick={() => onOpen(card.id)} className="box block min-h-target w-full p-3 text-left [overflow-wrap:anywhere] hover:border-fg">
      <span className="flex items-center gap-2">
        <span role="img" aria-label={word} title={word}><Chip tone={TONE[card.priority]}>{letter}</Chip></span>
        {!simple && <span className="mono text-sm text-mut">{card.id}</span>}
      </span>
      <span className="mt-1 block font-medium">{card.title}</span>
      <span className="mt-1 block text-sm text-mut">
        {card.projectName} · {say(card.status)}
        {card.stage === 'merged' && card.mergedAt !== undefined && <span className="figures"> · {clock(card.mergedAt)}</span>}
      </span>
      {card.assignee && <span className="mt-1 block text-sm text-mut" data-pick="who has it">{say(card.assignee)}</span>}
      {card.problem && <span className="mt-1 block text-sm text-bad">Problem: {say(card.problem)}</span>}
    </button>
  );
}

function Column({ column, onOpen }: { column: BoardColumn; onOpen: (id: string) => void }) {
  const eink = useAppearance()[0] === 'eink';
  const heading = useId();
  const total = column.cards.length;
  // E-ink pages through every card; elsewhere the first few show and the rest are counted.
  const listed = eink ? column.cards : column.cards.slice(0, PER_COLUMN);
  const more = total - listed.length;
  return (
    // A page's buttons wrap in a narrow column.
    <section aria-labelledby={heading} data-pick={`the ${column.name} column`} className="min-w-0 space-y-2 [&_nav]:flex-wrap">
      <h2 id={heading} className="text-lg">{column.name} <span className="figures text-mut">{total}</span></h2>
      {total === 0
        ? <p className="text-mut">Nothing here.</p>
        : (
          <Paged items={listed} pageSize={PER_COLUMN} label={column.name}>
            {(card) => <Card key={card.id} card={card} onOpen={onOpen} />}
          </Paged>
        )}
      {more > 0 && <p className="figures text-mut">and {more} more</p>}
    </section>
  );
}

/** `since` is when "today" began; left out, it is this device's midnight. */
export function Board({ cards, onOpen, since = midnight() }: { cards: readonly BoardCard[]; onOpen: (id: string) => void; since?: number }) {
  return (
    <div className="grid items-start gap-3 grid-cols-[repeat(auto-fill,minmax(min(100%,12rem),1fr))]">
      {boardColumns(cards, since).map((c) => <Column key={c.key} column={c} onOpen={onOpen} />)}
    </div>
  );
}
