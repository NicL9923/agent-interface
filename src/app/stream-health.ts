import { useEffect, useState, useSyncExternalStore } from "react";

const streams = new Map<string, { up: boolean; since: number }>();

/** How long a stream stays down before the connection notice says live updates stopped. */
export const STREAM_NOTICE_MS = 20_000;
/** How often a poll still reads while the stream that announces its changes is live. */
export const LIVE_POLL_MS = 2 * 60_000;
/** The name the open chat's change stream reports under, which the draft's poll reads too. */
export const chatStream = (botId: string) => `chat:${botId}`;

const listeners = new Set<() => void>();
let version = 0;

/** Records a stream's state; `undefined` forgets it. A state it already has keeps its time. */
export function reportStream(name: string, up: boolean | undefined) {
  const held = streams.get(name);
  if (up === undefined) {
    if (!held) return;
    streams.delete(name);
  } else if (held?.up === up) return;
  else streams.set(name, { up, since: Date.now() });
  version++;
  for (const listener of listeners) listener();
}

/** Whether the named stream is open and has heard from the server since it last connected or failed. */
export function streamUp(name: string) {
  return streams.get(name)?.up === true;
}

function downSince(names: readonly string[]) {
  let earliest: number | undefined;
  for (const name of names) {
    const held = streams.get(name);
    if (held && !held.up && (earliest === undefined || held.since < earliest))
      earliest = held.since;
  }
  return earliest;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** True once one of `names` has been down for `afterMs` without a break. */
export function useStreamsDown(names: readonly string[], afterMs: number) {
  useSyncExternalStore(subscribe, () => version);
  const since = downSince(names);
  const [, wake] = useState(0);
  useEffect(() => {
    if (since === undefined) return;
    const wait = since + afterMs - Date.now();
    if (wait <= 0) return;
    const timer = setTimeout(() => wake((count) => count + 1), wait);
    return () => clearTimeout(timer);
  }, [since, afterMs]);
  return since !== undefined && Date.now() - since >= afterMs;
}

/** Forgets every stream, as a test's fresh page would. */
export function resetStreamHealth() {
  streams.clear();
  version++;
}
