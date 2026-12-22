// A small word with a state. UX: never state by colour alone, so a chip always carries its word; AMOLED and E-ink
// get a border in the text colour (design: every tinted chip also has a border).
import type { ReactNode } from 'react';
import { cx } from '../lib/ui.ts';

export type Tone = 'neutral' | 'ok' | 'warn' | 'bad' | 'acc';
const TONE: Record<Tone, string> = {
  neutral: 'bg-sunk text-fg', ok: 'bg-oks text-ok', warn: 'bg-warns text-warn', bad: 'bg-bads text-bad', acc: 'bg-accs text-acc',
};

export function Chip({ tone = 'neutral', children, title, className }: { tone?: Tone; children: ReactNode; title?: string; className?: string }) {
  return <span title={title} className={cx('chip inline-flex min-h-6 items-center rounded-ui px-3 text-sm font-medium', TONE[tone], className)}>{children}</span>;
}
