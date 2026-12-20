// A small word with a state. UX: never state by colour alone, so a chip always carries its word; AMOLED and E-ink
// get a border in the text colour (design: every tinted chip also has a border).
import type { ReactNode } from 'react';
import { cx } from '../lib/ui.ts';

export type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'acc';
const TONE: Record<Tone, string> = {
  neutral: 'bg-sunk text-fg', ok: 'bg-oks text-ok', warn: 'bg-warns text-warn', bad: 'bg-bads text-bad', acc: 'bg-accs text-acc',
};

export function Chip({ tone = 'neutral', children, title, onClick, className }: { tone?: Tone; children: ReactNode; title?: string; onClick?: () => void; className?: string }) {
  const look = cx('chip inline-flex items-center rounded-ui px-3 text-sm font-medium', TONE[tone], className);
  // A chip that does something is a real button, so it is 44 px tall like every other one.
  return onClick
    ? <button type="button" title={title} onClick={onClick} className={cx(look, 'min-h-target hover:underline')}>{children}</button>
    : <span title={title} className={cx(look, 'min-h-6')}>{children}</span>;
}
