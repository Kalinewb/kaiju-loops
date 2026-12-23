// The board on Now: Ready, Building, Tests, Review and Merged today. UX: a column shows a handful of cards and an "and N
// more" button for the rest (Miller, Chunking), a board flows left to right (Jakob), and columns are regions (Common Region). E-ink has
// pages instead. A card is one button, so its words follow the mode here; "Show technical detail" belongs to the detail.
import { createContext, useContext, useId, useState } from 'react';
import { PRIORITY_LETTER, boardColumns } from '../../../../shared/board.ts';
import type { BoardCard, BoardColumn } from '../../../../shared/board.ts';
import { initials } from '../../../../shared/initials.ts';
import type { Words } from '../../../../shared/api.ts';
import type { Priority } from '../../../../shared/pick.ts';
import { Button } from '../../components/Button.tsx';
import { Chip } from '../../components/Chip.tsx';
import type { Tone } from '../../components/Chip.tsx';
import { Paged } from '../../components/Paged.tsx';
import { useAppearance } from '../../lib/appearance.ts';
import { timeOfDay } from '../../../../shared/time-of-day.ts';
import { useMode } from '../../lib/mode.ts';
import { useMovedCards } from '../../lib/moved-cards.ts';
import { useNarrow } from '../../lib/narrow.ts';
import { useScope } from '../../lib/scope.ts';
import { useNewCards } from '../../lib/seen-cards.ts';

const PER_COLUMN = 4;
const TONE: Record<Priority, Tone> = { critical: 'bad', high: 'warn', medium: 'acc', low: 'neutral' };

// The ids of the cards that moved since the owner last looked; a card in it says "new".
const NewCards = createContext<ReadonlySet<string>>(new Set());

// The cards that moved with the last answer, which are seen arriving in their column, and how to forget them.
const MovedCards = createContext<{ ids: ReadonlySet<string>; settle: () => void }>({ ids: new Set(), settle: () => {} });

const midnight = () => new Date().setHours(0, 0, 0, 0);

function Card({ card, onOpen }: { card: BoardCard; onOpen: (id: string) => void }) {
  const simple = useMode() === 'simple';
  const say = (w: Words) => (simple ? w.plain : <span className="mono">{w.tech}</span>);
  const { letter, word } = PRIORITY_LETTER[card.priority];
  const fresh = useContext(NewCards).has(card.id);
  const mark = initials(card.person ?? '');
  const moved = useContext(MovedCards).ids.has(card.id);
  return (
    <button type="button" onClick={() => onOpen(card.id)} data-state={card.line} className={`box block min-h-target w-full p-3 text-left [overflow-wrap:anywhere] hover:border-fg${moved ? ' enter-card' : ''}`}>
      <span className="flex items-center gap-2">
        {fresh && <Chip tone="acc">new</Chip>}
        <span role="img" aria-label={word} title={word}><Chip tone={TONE[card.priority]}>{letter}</Chip></span>
        {!simple && <span className="mono text-sm text-mut">{card.id}</span>}
      </span>
      <span className="mt-1 block font-medium">{card.title}</span>
      <span className="mt-1 block text-sm text-mut">
        {card.projectName} · {say(card.status)}
        {card.stage === 'merged' && card.mergedAt !== undefined && <span className="figures"> · {timeOfDay(card.mergedAt)}</span>}
      </span>
      {card.problem && <span className="mt-1 block text-sm text-bad">Problem: {say(card.problem)}</span>}
      {card.stuck && <span className="mt-1 block text-sm text-warn" data-pick="stuck">{say(card.stuck)}</span>}
      {card.assignee && (
        <span className="mt-2 flex items-center justify-end gap-2 text-sm text-mut">
          {/* The name is read beside it, so the circle is for the eye only. */}
          {mark && <span aria-hidden="true" className="figures flex size-7 shrink-0 items-center justify-center rounded-full border border-current text-xs">{mark}</span>}
          <span className="min-w-0 text-right" data-pick="who has it">{say(card.assignee)}</span>
        </span>
      )}
    </button>
  );
}

function Column({ column, onOpen }: { column: BoardColumn; onOpen: (id: string) => void }) {
  const heading = useId();
  const total = column.cards.length;
  return (
    // A page's buttons wrap in a narrow column.
    <section aria-labelledby={heading} data-pick={`the ${column.name} column`} className="min-w-0 space-y-2 [&_nav]:flex-wrap">
      <h2 id={heading} className="text-lg">{column.name} <span className="figures text-mut">{total}</span></h2>
      {total === 0
        ? <p className="text-mut">Nothing here.</p>
        : <Cards column={column} onOpen={onOpen} />}
    </section>
  );
}

// The cards of one column: a handful and a button for the rest, or every card paged on E-ink.
function Cards({ column, onOpen, onShowAll }: { column: BoardColumn; onOpen: (id: string) => void; onShowAll?: () => void }) {
  const eink = useAppearance()[0] === 'eink';
  const [all, setAll] = useState(false);
  const { settle } = useContext(MovedCards);
  const listed = eink || all ? column.cards : column.cards.slice(0, PER_COLUMN);
  const label = all ? 'Show fewer' : `and ${column.cards.length - PER_COLUMN} more`;
  return (
    <>
      {eink
        ? (
          <Paged items={listed} pageSize={PER_COLUMN} label={column.name}>
            {(card) => <Card key={card.id} card={card} onOpen={onOpen} />}
          </Paged>
        )
        // Keyed by card, not by place as Paged does: a card that leaves must not take the keyboard from the ones below it.
        : <ul aria-label={column.name} className="space-y-2">{listed.map((card) => <li key={card.id}><Card card={card} onOpen={onOpen} /></li>)}</ul>}
      {!eink && column.cards.length > PER_COLUMN && (
        <Button className="figures w-full" aria-expanded={all} aria-label={`${label} in ${column.name}`} onClick={() => { settle(); setAll(!all); if (!all) onShowAll?.(); }}>{label}</Button>
      )}
    </>
  );
}

// On a phone a column is one full-width row with its count; pressing it shows or hides its cards (Fitts: a big target).
function PhoneColumn({ column, open, onToggle, onKeepOpen, onOpen }: { column: BoardColumn; open: boolean; onToggle: () => void; onKeepOpen: () => void; onOpen: (id: string) => void }) {
  const body = useId();
  const total = column.cards.length;
  return (
    <section data-pick={`the ${column.name} column`} className="min-w-0 space-y-2 [&_nav]:flex-wrap">
      {total === 0
        ? <p className="flex min-h-target items-center justify-between text-lg"><span>{column.name}</span> <span className="figures text-mut">0</span></p>
        : (
          <h2 className="text-lg">
            <button type="button" aria-expanded={open} aria-controls={body} onClick={onToggle} className="box flex min-h-target w-full items-center justify-between px-3 text-left hover:border-fg">
              <span>{column.name}</span> <span className="figures text-mut">{total}</span>
            </button>
          </h2>
        )}
      {total > 0 && open && <div id={body} className="space-y-2"><Cards column={column} onOpen={onOpen} onShowAll={onKeepOpen} /></div>}
    </section>
  );
}

function PhoneBoard({ columns, onOpen }: { columns: BoardColumn[]; onOpen: (id: string) => void }) {
  // Until a row is pressed, the first of Building, Tests and Review that has cards is the open one.
  const first = columns.find((c) => (c.key === 'building' || c.key === 'tests' || c.key === 'review') && c.cards.length > 0)?.key;
  const [pressed, setPressed] = useState<Record<string, boolean>>({});
  const { settle } = useContext(MovedCards);
  return (
    <div className="space-y-3">
      {columns.map((c) => (
        <PhoneColumn key={c.key} column={c} open={pressed[c.key] ?? c.key === first} onToggle={() => { settle(); setPressed((p) => ({ ...p, [c.key]: !(p[c.key] ?? c.key === first) })); }}
          // Asking for all of a row's cards keeps it open, also when new data would open another row instead.
          onKeepOpen={() => setPressed((p) => ({ ...p, [c.key]: true }))} onOpen={onOpen} />
      ))}
    </div>
  );
}

/** `since` is when "today" began; left out, it is this device's midnight. */
export function Board({ cards, onOpen, since = midnight() }: { cards: readonly BoardCard[]; onOpen: (id: string) => void; since?: number }) {
  const narrow = useNarrow();
  const fresh = useNewCards(cards);
  const [scope] = useScope();
  const [ids, settle] = useMovedCards(cards, `${scope} ${narrow ? 'phone' : 'wide'}`);
  const columns = boardColumns(cards, since);
  return (
    <NewCards.Provider value={fresh}>
      <MovedCards.Provider value={{ ids, settle }}>
        {narrow
          ? <PhoneBoard columns={columns} onOpen={onOpen} />
          : (
            <div className="grid items-start gap-3 grid-cols-[repeat(auto-fill,minmax(min(100%,12rem),1fr))]">
              {columns.map((c) => <Column key={c.key} column={c} onOpen={onOpen} />)}
            </div>
          )}
      </MovedCards.Provider>
    </NewCards.Provider>
  );
}
