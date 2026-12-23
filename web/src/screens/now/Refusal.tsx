// The line that says why the server refused a press, in both wordings. It takes the keyboard when a refusal appears; with
// none it is not drawn. A div, as the wording button and the other wording stand inside it.
import { useEffect, useRef } from 'react';
import { Said } from '../../components/Words.tsx';
import type { bothWords } from '../../lib/api.ts';

export function Refusal({ words }: { words: ReturnType<typeof bothWords> | null }) {
  const line = useRef<HTMLDivElement>(null);
  useEffect(() => { if (words) line.current?.focus(); }, [words]);
  if (!words) return null;
  return <div ref={line} tabIndex={-1} role="alert" className="text-bad"><Said {...words} /></div>;
}
