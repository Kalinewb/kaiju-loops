import { useLayoutEffect, useRef } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';

/** The app changes pages without loading them, so the browser keeps the scroll position: a new page is moved to its top
 *  here (Jakob's Law). Back and Forward are left to the browser, and so is a change of only the query, the hash or the
 *  state. A layout effect, so that a page that then brings something of its own into sight (in an effect) stays there. */
export function useStartAtTop() {
  const { pathname } = useLocation();
  const how = useNavigationType();
  const shown = useRef(pathname);
  useLayoutEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    if (how !== 'POP') window.scrollTo(0, 0);
  }, [pathname, how]);
}
