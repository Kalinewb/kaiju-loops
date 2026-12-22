// The line that says why the server refused a press. It takes the keyboard when its words appear; with none it is not drawn.
import { useEffect, useRef } from 'react';

export function Refusal({ text }: { text: string }) {
  const line = useRef<HTMLParagraphElement>(null);
  useEffect(() => { if (text) line.current?.focus(); }, [text]);
  if (!text) return null;
  return <p ref={line} tabIndex={-1} role="alert" className="text-bad">{text}</p>;
}
