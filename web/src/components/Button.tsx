// Buttons. UX: one thing stands out per screen, so only one button is filled (Von Restorff); every target is 44 px (Fitts).
import { Link } from 'react-router-dom';
import type { ComponentProps } from 'react';
import { cx } from '../lib/ui.ts';

export type Variant = 'filled' | 'plain' | 'quiet' | 'danger';

/** How a button looks. Shared by Button and LinkButton, so the two cannot drift apart. */
export function buttonClass(variant: Variant = 'plain', className?: string) {
  return cx(
    'inline-flex min-h-target min-w-target items-center justify-center gap-2 rounded-ui px-4 text-base font-medium no-underline transition-colors duration-(--dur-fast) disabled:cursor-not-allowed disabled:opacity-50',
    variant === 'filled' && 'border border-acc bg-acc text-accfg hover:opacity-90',
    variant === 'plain' && 'border border-field bg-panel text-fg hover:border-fg',
    variant === 'quiet' && 'border border-transparent bg-transparent text-mut hover:bg-sunk hover:text-fg',
    variant === 'danger' && 'border border-bad bg-panel text-bad hover:bg-bads',
    className,
  );
}

export function Button({ variant = 'plain', className, type = 'button', ...p }: ComponentProps<'button'> & { variant?: Variant }) {
  return <button type={type} data-variant={variant} {...p} className={buttonClass(variant, className)} />;
}

/** A link to another page that looks like a button: one action, one Tab stop. */
export function LinkButton({ variant = 'plain', className, ...p }: ComponentProps<typeof Link> & { variant?: Variant }) {
  return <Link data-variant={variant} {...p} className={buttonClass(variant, className)} />;
}
