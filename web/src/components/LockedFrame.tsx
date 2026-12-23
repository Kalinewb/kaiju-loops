// The only place that shows a page a model wrote (shared/locked-page.ts). The frame's sandbox is empty, so nothing in the
// page runs or sends and it has no way into VibMngr; the page's own policy also forbids loading anything. The page is handed
// to the frame whole and never put into our own page. Its colours are its own, so ours are not applied inside.
import { lockedDocument } from '../../../shared/locked-page.ts';
import { cx } from '../lib/ui.ts';

export function LockedFrame({ title, html, css, className }: { title: string; html: string; css: string; className?: string }) {
  let page: string;
  try {
    page = lockedDocument({ title, html, css });
  } catch {
    return <p className={className}>This example cannot be shown.</p>;
  }
  return <iframe sandbox="" srcDoc={page} referrerPolicy="no-referrer" title={title} className={cx('block rounded-ui border border-line', className)} />;
}
