// A pressed button that an answer takes off the page would take the keyboard with it, so the keyboard is handed on.
import { useEffect, useRef } from 'react';

type Target = () => HTMLElement | null | undefined;

/**
 * `keep(to)` remembers what has the keyboard now. Once that leaves the page, `to` gets it, unless the person moved it.
 * `to` answers undefined while its target cannot take the keyboard yet; it is asked again after the next drawing.
 */
export function useHandOver(): (to: Target) => void {
  const held = useRef<{ node: Element; to: Target } | null>(null);
  useEffect(() => {
    const h = held.current;
    if (!h || h.node.isConnected) return;
    const at = document.activeElement;
    const free = !at || at === document.body || at === h.node;
    const target = free ? h.to() : null;
    if (target === undefined) return;
    held.current = null;
    target?.focus();
  });
  return (to) => { held.current = document.activeElement ? { node: document.activeElement, to } : null; };
}
