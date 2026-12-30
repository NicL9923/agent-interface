import { request } from "../client-api";
import { deviceHeartbeatMs, deviceIdleMs } from "../shared/device-activity";
import { deviceId } from "./device-id";
import { accountGeneration } from "./account-epoch";
import { useActiveWindow } from "./use-active-window";

type Report = { state: "active" | "inactive"; idleMs?: number };
// One report in flight at a time, and at most one waiting behind it: the latest. A waiting report is
// worked out only as it goes, so a slow server never receives an old "active" after the window was
// left, and the idle time it carries is the time at sending, which the server stamps.
// A report made for an account generation that has ended, including the "inactive" its unmounting
// sends, never goes: the next account may be signed in by the time it would.
let sending = false;
let next: { current: () => Report; generation: number } | undefined;
function report(current: () => Report, generation: number) {
  next = { current, generation };
  if (sending) return;
  sending = true;
  void (async () => {
    while (next) {
      const waiting = next;
      next = undefined;
      if (waiting.generation !== accountGeneration()) continue;
      const body = {
        deviceId: deviceId(),
        ...waiting.current(),
        // Reminder times are shown in the zone this device is in.
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      };
      // Activity is a hint: a failed report only means this device's alerts follow the old rule a while longer.
      await request("PUT /devices/activity", { body, keepalive: true }).catch(() => {});
    }
    sending = false;
  })();
}

/**
 * Tells the server this browser is the device its person is using, on any screen, while it is
 * focused and touched in the last five minutes. Notifications then go only to the devices in use.
 * A sign-out or another account sends nothing for the account that left, whose session may be gone or
 * replaced by then; the server stops counting the device as in use once its reports stop.
 */
export function useDeviceActivity(userId: string | undefined) {
  useActiveWindow({
    enabled: !!userId,
    heartbeatMs: deviceHeartbeatMs,
    idleMs: deviceIdleMs,
    resetKey: userId,
    session: () => {
      let generation: number | null = null;
      return {
        onUpdate: ({ active, wasActive, sample }) => {
          if (!wasActive && active) generation = accountGeneration();
          const current = generation ?? accountGeneration();
          report(() => {
            const now = sample();
            return now.active ? { state: "active", idleMs: now.idleMs } : { state: "inactive" };
          }, current);
        },
        onLeave: () => {
          report(() => ({ state: "inactive" }), generation ?? accountGeneration());
        },
      };
    },
  });
}
