// A pressed button that an answer takes off the page would take the keyboard with it, so the keyboard is handed on.
import { useEffect, useRef } from 'react';

/** `keep(to)` remembers what has the keyboard now. Once that leaves the page, `to` gets it, unless the person moved it. */
export function useHandOver(): (to: () => HTMLElement | null) => void {
  const held = useRef<{ node: Element; to: () => HTMLElement | null } | null>(null);
  useEffect(() => {
    const h = held.current;
    if (!h || h.node.isConnected) return;
    held.current = null;
    const at = document.activeElement;
    if (!at || at === document.body || at === h.node) h.to()?.focus();
  });
  return (to) => { held.current = document.activeElement ? { node: document.activeElement, to } : null; };
}
