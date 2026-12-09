import { useLayoutEffect, useRef } from "react";

/**
 * Render-time referential memoization cache for incremental lists (e.g. streaming markdown blocks).
 * Reuses the previous rendered result for any index whose inputs have not changed, without forcing
 * a second render pass on every streamed token.
 */
export function useCachedMap<T, R>(
  items: readonly T[],
  reuse: (previous: R, item: T) => boolean,
  build: (item: T) => R,
): R[] {
  const kept = useRef<R[]>([]);
  const next = items.map((item, index) => {
    const old = kept.current[index];
    return old !== undefined && reuse(old, item) ? old : build(item);
  });
  useLayoutEffect(() => {
    kept.current = next;
  });
  return next;
}
