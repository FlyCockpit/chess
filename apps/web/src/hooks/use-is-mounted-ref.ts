import { useEffect, useLayoutEffect, useRef } from "react";

/**
 * Tracks whether the owning page/component is still committed in the DOM.
 *
 * Uses a layout-effect cleanup on the client so unmounting inside a React
 * transition flips the ref synchronously during commit (before any passive
 * effect or pending microtask continuation can run), while staying silent
 * under SSR.
 */
export function useIsMountedRef() {
  const mounted = useRef(true);
  const useCommitEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
  useCommitEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}
