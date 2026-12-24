// The messages, with Undo. UX: no confirmation dialogs, do it and offer Undo (Flow). On a phone they sit above the bottom bar.
import { useMode } from '../lib/mode.ts';
import { dismiss, holdToast, releaseToast, useToasts } from '../lib/toast.ts';
import type { ToastItem } from '../lib/toast.ts';
import { Said } from './Words.tsx';

export { toast } from '../lib/toast.ts';

export function ToastHost() {
  const list = useToasts();
  const simple = useMode() === 'simple';
  const sentence = ({ text, words, oneWording }: ToastItem) => {
    if (!words) return text;
    if (!oneWording) return <Said {...words} />;
    return simple ? words.plain : <span className="mono">{words.tech}</span>;
  };
  return (
    <div className="pointer-events-none fixed inset-x-3 bottom-[calc(var(--spacing-bar)+var(--spacing-fab)+1.5rem)] z-[60] flex flex-col items-center gap-2 wide:bottom-4 wide:items-start" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} role={t.tone === 'bad' ? 'alert' : 'status'}
          onPointerEnter={() => holdToast(t.id, 'pointer')} onPointerLeave={() => releaseToast(t.id, 'pointer')}
          onFocus={() => holdToast(t.id, 'focus')} onBlur={(e) => { if (!e.relatedTarget || !e.currentTarget.contains(e.relatedTarget as Node)) releaseToast(t.id, 'focus'); }}
          className={`enter-toast pointer-events-auto flex w-full max-w-md items-center gap-3 rounded-ui border-2 py-1 pl-4 pr-1 ${t.tone === 'bad' ? 'border-bad bg-bads text-bad' : 'border-line bg-panel text-fg'}`}>
          <span className="min-w-0 flex-1 py-2 [overflow-wrap:anywhere]">{sentence(t)}</span>
          {t.action && <button type="button" className="min-h-target shrink-0 rounded-ui px-3 font-semibold text-acc underline" onClick={async () => { dismiss(t.id); await t.action!.run(); }}>{t.action.label}</button>}
          <button type="button" className="flex min-h-target min-w-target shrink-0 items-center justify-center rounded-ui text-lg text-mut hover:text-fg" aria-label="Dismiss" onClick={() => dismiss(t.id)}>×</button>
        </div>
      ))}
    </div>
  );
}
