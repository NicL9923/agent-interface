import { useEffect, useState } from "react";

/** How long a transient disconnect stays off the screen before showing a notice. */
export const OUTAGE_GRACE_MS = 3_000;
/** How long an outage lasts before expanding to show its full reason and retry button. */
export const OUTAGE_LASTING_MS = 10_000;

export type Outage = {
  shown: boolean;
  lasting: boolean;
  recoveries: number;
};

type State = {
  scope: string;
  down: boolean;
  definite: boolean;
  shown: boolean;
  lasting: boolean;
  recoveries: number;
};

/**
 * Simple connection-outage debounce hook. Waits `OUTAGE_GRACE_MS` before showing a transient
 * loss (unless `definite` is true) and marks it `lasting` after `OUTAGE_LASTING_MS`. Counts
 * recoveries when a shown outage clears within the same `scope`.
 */
export function useOutage(down: boolean, definite = false, scope = ""): Outage {
  const [state, setState] = useState<State>({
    scope,
    down,
    definite,
    shown: down && definite,
    lasting: down && definite,
    recoveries: 0,
  });

  if (state.scope !== scope || state.down !== down || state.definite !== definite) {
    const sameScope = state.scope === scope;
    if (!down) {
      const recovered = sameScope && state.shown;
      setState({
        scope,
        down,
        definite,
        shown: false,
        lasting: false,
        recoveries: recovered ? state.recoveries + 1 : state.recoveries,
      });
    } else if (definite) {
      setState({
        ...state,
        scope,
        down,
        definite,
        shown: true,
        lasting: true,
      });
    } else {
      setState({
        ...state,
        scope,
        down,
        definite,
        shown: sameScope ? state.shown : false,
        lasting: sameScope ? state.lasting : false,
      });
    }
  }

  useEffect(() => {
    if (!down || definite) return;

    const showTimer = setTimeout(() => {
      setState((prev) => ({ ...prev, scope, shown: true }));
    }, OUTAGE_GRACE_MS);

    const lastingTimer = setTimeout(() => {
      setState((prev) => ({ ...prev, scope, shown: true, lasting: true }));
    }, OUTAGE_LASTING_MS);

    return () => {
      clearTimeout(showTimer);
      clearTimeout(lastingTimer);
    };
  }, [down, definite, scope]);

  const sameScope = state.scope === scope;
  const shown = down && (definite || (sameScope && state.shown));
  const lasting = down && (definite || (sameScope && state.lasting));
  return { shown, lasting, recoveries: state.recoveries };
}
