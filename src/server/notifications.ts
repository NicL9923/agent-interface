import https from "node:https";
import * as webpush from "web-push";
import { Effect, type Fiber } from "effect";
import { InvalidInput } from "../shared/errors.js";
import { fromPromise, makeJobs, makeManagedScope, type ManagedScope } from "./effect-support.js";
import { allowedIdentity, type Config } from "./config.js";
import {
  resolveVettedAddresses,
  validateHttpEndpointUrl,
  type DnsLookup,
} from "./net/safe-http.js";
import { maxDeliveryAttempts, type Store } from "./store.js";
import type { Runtime, RuntimeEvent } from "../shared/types.js";
import { visibleTo } from "./bot-access.js";
import {
  accountMarker,
  ApnsError,
  createApnsSender,
  isDeadApnsToken,
  type ApnsBadgeSender,
  type ApnsClearSender,
  type ApnsRefreshSender,
  type ApnsSender,
  type NativeDevice,
} from "./apns.js";
import { WidgetRefresh } from "./widget-refresh.js";
import { FailureTracker, quietLog, safeError, type Log } from "./logging.js";
import { LiveActivities, type LiveActivitySender } from "./live-activity.js";
import { badgeFor, rosterOnce } from "./badge.js";
import { mapLimit } from "./concurrency.js";
import { digestCopy } from "../shared/event-copy.js";
import { isTimeInQuietHours } from "../shared/quiet-hours.js";
import { defaultEventSource } from "./store-events.js";
import { fireDueReminders } from "./reminders.js";
export type PushSender = (
  subscription: webpush.PushSubscription,
  payload: string,
) => Promise<unknown>;
export const MAX_PUSH_ENDPOINT_LENGTH = 8192;
/** Validates a Web Push subscription endpoint without DNS lookup (HTTPS only, <=8 KiB, no credentials or private/blocked hosts). */
export function validatePushEndpointUrl(raw: string): string {
  if (
    raw.length > MAX_PUSH_ENDPOINT_LENGTH ||
    Buffer.byteLength(raw, "utf8") > MAX_PUSH_ENDPOINT_LENGTH
  ) {
    throw new InvalidInput(
      `Push subscription endpoint must be at most ${MAX_PUSH_ENDPOINT_LENGTH} bytes.`,
    );
  }
  const validated = validateHttpEndpointUrl(raw, "push subscription endpoint", {
    requireHttpsUnlessLoopback: false,
    allowPrivate: false,
  });
  if (new URL(validated).protocol !== "https:") {
    throw new InvalidInput("Push subscription endpoint must use https://.");
  }
  return validated;
}
/** Creates an HTTPS agent that vets DNS answers at connect time to prevent SSRF and DNS rebinding. */
export function createSafePushAgent(
  lookupFn?: DnsLookup,
  options: Omit<https.AgentOptions, "keepAlive" | "lookup"> = {},
): https.Agent {
  const safeLookup: NonNullable<https.AgentOptions["lookup"]> = (hostname, opts, callback) => {
    const all = typeof opts === "object" && opts !== null && opts.all === true;
    void resolveVettedAddresses(hostname, {
      allowPrivate: false,
      label: "push subscription endpoint",
      ...(lookupFn !== undefined ? { lookupFn } : {}),
    }).then(
      (entries) => {
        if (all) callback(null, [...entries]);
        else {
          const first = entries[0];
          if (first) callback(null, first.address, first.family);
          else callback(new Error("No vetted addresses resolved."), "");
        }
      },
      (error: unknown) => {
        callback(error as NodeJS.ErrnoException, "");
      },
    );
  };
  return new https.Agent({
    ...options,
    keepAlive: false,
    lookup: safeLookup,
  });
}
/** Creates a Web Push sender that enforces endpoint validation and connect-time DNS vetting on every delivery. */
export function createWebPushSender(options?: {
  lookupFn?: DnsLookup;
  agent?: https.Agent;
  sendNotification?: typeof webpush.sendNotification;
}): PushSender {
  const agent = options?.agent ?? createSafePushAgent(options?.lookupFn);
  const sendNotification = options?.sendNotification ?? webpush.sendNotification;
  return async (subscription, payload) => {
    const endpoint = validatePushEndpointUrl(subscription.endpoint);
    return await sendNotification({ ...subscription, endpoint }, payload, {
      timeout: 15000,
      TTL: 86400,
      agent,
    });
  };
}
export function inQuietHours(
  settings: import("../shared/types.js").Preferences["notifications"],
  now = new Date(),
) {
  if (!settings?.quietStart || !settings.quietEnd) return false;
  return isTimeInQuietHours(settings.quietStart, settings.quietEnd, settings.timezone, now);
}
/** One place a notification can go: a browser's subscription or an iPhone or iPad. */
interface DeliveryTarget {
  endpoint: string;
  /** The installation behind it, when its client named one. Only such targets can be in use. */
  deviceId?: string;
  deliver(): Promise<void>;
  /**
   * Whether the recipient still holds this endpoint, read again when its turn comes: a browser or
   * phone moves to another member who signs in there, and one that signed out holds nothing.
   */
  held(): boolean;
  /** Whether the push service says this endpoint is gone for good. */
  dead(error: unknown): boolean;
  drop(): void;
  describe(error: unknown): string;
  /** The channel this delivery counts toward, so one channel's success cannot hide another's outage. */
  channel: FailureTracker;
  /** What a device left quiet still gets: the badge, for an iPhone or iPad. */
  quiet?(): Promise<void>;
}
// Delivery records under derived endpoints, so "delivered" to an endpoint always means it showed there.
const skippedEndpoint = (endpoint: string) => `skipped:${endpoint}`;
const deadEndpoint = (endpoint: string) => `dead:${endpoint}`;
/**
 * A push service's answer for a subscription that will never work again. Measured 2026-11-07 against
 * unknown endpoints: FCM answers 410, Mozilla 404, and Apple's Web Push 400 with reason BadDeviceToken
 * (its expired subscriptions answer 410 Unregistered, as APNs does).
 */
const webPushDead = (error: unknown) => {
  const { statusCode, body } = error as { statusCode?: number; body?: unknown };
  return (
    statusCode === 404 ||
    statusCode === 410 ||
    (statusCode === 400 && typeof body === "string" && body.includes("BadDeviceToken"))
  );
};
const timeoutErrorCodes = new Set([
  "ETIMEDOUT",
  "ESOCKETTIMEDOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "ABORT_ERR",
]);
function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
  if (typeof err.code === "string" && timeoutErrorCodes.has(err.code)) return true;
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  if (typeof err.message === "string" && /\btime(?:d\s*)?out\b/i.test(err.message)) return true;
  return err.cause !== undefined && err.cause !== error && isTimeoutError(err.cause);
}
type DeliveryGroup = ReturnType<Store["notifications"]["deliveryGroups"]>[number];
/** Coalescing floor for event-driven worker wakes so roster bursts do not thrash reconciliation. */
export const WORKER_WAKE_MS = 50;
type Job = "runtime" | "outbox" | "live" | "widgets";
export class BackgroundWorker {
  private readonly scope: ManagedScope = makeManagedScope();
  private loopFiber?: Fiber.Fiber<void, never> | undefined;
  private wakeFiber?: Fiber.Fiber<void, never> | undefined;
  private lastWakeAt = 0;
  private jobs = makeJobs<Job>((error) => this.loop.failure(error));
  private outbox?: Promise<void>;
  private outboxRequested = false;
  private stopped = false;
  private closeApns?: () => void;
  private retainedAt = 0;
  private submissionChecks = new Map<string, { count: number; next: number }>();
  readonly createdAt = Date.now();
  lastTickAt?: number;
  readonly loop: FailureTracker;
  readonly discovery: FailureTracker;
  discoveryEnabled?: boolean;
  readonly webPush: FailureTracker;
  readonly apns: FailureTracker;
  readonly clears: FailureTracker;
  readonly live: LiveActivities;
  readonly widgets: WidgetRefresh;
  /**
   * Learns which discovered routine runs are check-ins before they are stored, so a check-in this
   * server has not reconciled yet is still quiet. A failure leaves the events for the next tick.
   */
  identify?: (events: RuntimeEvent[]) => Promise<void>;
  constructor(
    private store: Store,
    private runtime: Runtime,
    private config: Config,
    private send?: PushSender,
    private sendApns?: ApnsSender,
    private log: Log = quietLog,
    sendLiveActivity?: LiveActivitySender,
    private sendClear?: ApnsClearSender,
    sendRefresh?: ApnsRefreshSender,
    private sendBadge?: ApnsBadgeSender,
  ) {
    this.loop = new FailureTracker(log, "Background worker");
    this.discovery = new FailureTracker(log, "WildBots event discovery");
    this.webPush = new FailureTracker(log, "Web Push delivery");
    this.apns = new FailureTracker(log, "APNs delivery");
    this.clears = new FailureTracker(log, "Notification clearing");
    if (!sendApns && config.apns) {
      const sender = createApnsSender(config.apns)!;
      this.sendApns = sender;
      sendLiveActivity ??= sender.liveActivity;
      this.sendClear ??= sender.clear;
      sendRefresh ??= sender.refresh;
      this.sendBadge ??= sender.badge;
      this.closeApns = () => sender.close();
    }
    this.live = new LiveActivities(store, runtime, config, sendLiveActivity, log);
    this.widgets = new WidgetRefresh(store, runtime, config, sendRefresh, log);
    if (!send && config.vapidPublicKey) {
      webpush.setVapidDetails(config.vapidSubject, config.vapidPublicKey, config.vapidPrivateKey);
      this.send = createWebPushSender();
    }
    // LIFO scope finalizers: forked periodic/wake fibers interrupt first, then active jobs drain
    // (including any recovery-triggered outbox rerun), then the APNs transport closes last.
    this.scope.addFinalizer(() => this.closeApns?.());
    this.scope.addFinalizer(() => this.jobs.drain());
  }
  start() {
    if (this.loopFiber || this.stopped) return;
    this.loopFiber = this.scope.forkPeriodic(
      "5 seconds",
      Effect.sync(() => {
        void this.schedule();
      }),
      { immediate: true, mode: "fixed", unref: true },
    );
  }
  /** Schedules a coalesced pass so event-driven state changes reconcile without waiting for the 5 s interval. */
  wake() {
    if (this.stopped || this.wakeFiber) return;
    const delay = Math.max(WORKER_WAKE_MS, this.lastWakeAt + WORKER_WAKE_MS - Date.now());
    const fiber = this.scope.delay(
      delay,
      Effect.sync(() => {
        if (this.stopped) return;
        this.lastWakeAt = Date.now();
        void this.schedule();
      }),
      { unref: true },
    );
    this.wakeFiber = fiber;
    fiber.addObserver(() => {
      if (this.wakeFiber === fiber) this.wakeFiber = undefined;
    });
  }
  stop(): Promise<void> {
    this.stopped = true;
    this.loopFiber = undefined;
    this.wakeFiber = undefined;
    return this.scope.close();
  }
  async tick() {
    if (this.stopped) return;
    await Promise.all(this.schedule());
    await this.outbox;
  }
  private schedule() {
    const outbox = this.flushOutbox();
    const runtime = this.runJob("runtime", async () => {
      await this.reconcileRuntime();
      // Include newly discovered events in this tick, even if delivery took its
      // snapshot before discovery finished. A busy outbox queues one more pass.
      void this.flushOutbox();
    });
    const live = this.runJob("live", async () => {
      try {
        await this.live.tick();
      } catch (error) {
        this.live.push.failure(error);
      }
    });
    const widgets = this.runJob("widgets", async () => {
      try {
        await this.widgets.tick();
      } catch (error) {
        this.widgets.push.failure(error);
      }
    });
    return [outbox, runtime, live, widgets];
  }
  private runJob(name: Job, work: () => Promise<void>, rerun?: () => boolean) {
    return this.jobs.run(
      name,
      fromPromise(() => work()),
      rerun,
    );
  }
  private flushOutbox() {
    this.outboxRequested = true;
    return (this.outbox = this.runJob(
      "outbox",
      async () => {
        this.outboxRequested = false;
        await this.processOutbox();
      },
      () => this.outboxRequested,
    ));
  }
  private async processOutbox() {
    try {
      this.store.events.enqueueKnownEvents();
      // Before delivery, so a due reminder goes out in this same pass. Its failure holds up nothing else.
      let reminders: { error: unknown } | undefined;
      const checkReminders = () => {
        if (reminders) return;
        try {
          fireDueReminders(this.store);
        } catch (error) {
          reminders = { error };
        }
      };
      checkReminders();
      const expired = this.store.notifications.expireNotifications();
      if (expired)
        this.log.info({ expired }, "Expired notifications that stayed undelivered for a day");
      if (Date.now() - this.retainedAt >= 3600000) {
        this.retainedAt = Date.now();
        const removed = this.store.retention.pruneRetention();
        if (removed.sessions || removed.notifications)
          this.log.info(removed, "Removed expired sessions and old notifications");
      }
      await this.deliver(checkReminders);
      // Clearing is a courtesy; its failures never hold up delivery.
      try {
        await this.clearRead();
      } catch (error) {
        this.clears.failure(error);
      }
      if (reminders) throw reminders.error;
      this.loop.success();
    } catch (error) {
      this.loop.failure(error);
    } finally {
      this.lastTickAt = Date.now();
    }
  }
  private async reconcileRuntime() {
    // Receipt recovery can stall before the first discovery capability check.
    this.discoveryEnabled ??= true;
    try {
      // Each assistant's runtime says whether it can look a request up, asked once per pass.
      const asked = new Map<string, Promise<boolean>>();
      const idempotent = (botId: string) => {
        let known = asked.get(botId);
        if (!known)
          asked.set(
            botId,
            (known = this.runtime
              .capabilities(botId)
              .then((capabilities) => capabilities.idempotency.supported)),
          );
        return known;
      };
      for (const pending of this.store.submissions.pending()) {
        const id = pending.input.requestId;
        const previous = this.submissionChecks.get(id);
        if (previous && previous.next > Date.now()) continue;
        const count = (previous?.count ?? 0) + 1;
        this.submissionChecks.set(id, {
          count,
          next: Date.now() + Math.min(60_000, 5000 * 2 ** Math.min(count - 1, 4)),
        });
        try {
          if (!(await idempotent(pending.input.botId))) continue;
          const receipt = await this.runtime.lookupSubmission(
            pending.input.requestId,
            pending.input.botId,
          );
          if (receipt) this.store.submissions.receipt(receipt);
        } catch {
          /* Preserve uncertain intent, never replay. */
        }
      }
      for (const id of this.submissionChecks.keys())
        if (this.store.submissions.submission(id)?.receipt.status !== "uncertain")
          this.submissionChecks.delete(id);
      // Each runtime's events resume from its own cursor. One that fails, or has no durable events, keeps its cursor
      // and holds up no other.
      let failure: { error: unknown } | undefined;
      const sources = this.runtime.eventSources?.();
      this.discoveryEnabled = !sources || sources.length > 0;
      for (const source of sources ?? [defaultEventSource]) {
        try {
          // A runtime with event sources refuses one without durable events itself; a lone runtime is asked here.
          if (!sources) {
            const durable = (await this.runtime.capabilities()).durableEvents;
            this.discoveryEnabled = durable.supported;
            if (!durable.supported)
              throw new Error(durable.reason ?? "Durable events are unavailable");
          }
          const discovery = await this.runtime.discoverEvents(
            this.store.events.cursor(source),
            source,
          );
          // Titles name the assistant; a roster failure keeps the previous names.
          if (discovery.events.length)
            try {
              const bots = await this.runtime.listBots();
              this.store.botNames = new Map(bots.map((bot) => [bot.id, bot.name] as const));
            } catch {
              /* Fall back to the last known names. */
            }
          if (this.identify) await this.identify(discovery.events);
          this.store.events.recordEvents(discovery.events, discovery.cursor, source);
        } catch (error) {
          failure ??= { error };
        }
      }
      if (failure) throw failure.error;
      this.discovery.success();
    } catch (error) {
      this.discovery.failure(error);
    }
  }
  private async deliver(checkReminders: () => void) {
    if (!this.send && !this.sendApns) return;
    const roster = rosterOnce(this.runtime);
    const notifications = this.store.notifications;
    const boundary = notifications.newestNotification();
    const byUser = new Map<string, DeliveryGroup[]>();
    for (const item of this.store.notifications.deliveryGroups()) {
      const list = byUser.get(item.user_id);
      if (list) list.push(item);
      else byUser.set(item.user_id, [item]);
    }
    await mapLimit([...byUser.values()], 4, async (groups) => {
      const timedOut = new Map<string, string>();
      const urgent: DeliveryGroup[] = [];
      const ordinary: DeliveryGroup[] = [];
      for (const group of groups) {
        const { kind } = JSON.parse(group.payload) as { kind?: unknown };
        (kind === "reminder" || kind === "security" ? urgent : ordinary).push(group);
      }
      let remainingUrgent = 8,
        after = boundary,
        burst = 0,
        next = 0,
        priority = 0;
      while (next < ordinary.length || priority < urgent.length) {
        if (priority === urgent.length && remainingUrgent > 0) {
          // A reminder can become due during a send without any change to the outbox.
          checkReminders();
          const latest = notifications.newestNotification();
          if (latest > after && groups[0]) {
            const added = notifications.urgentSince(groups[0].user_id, after, remainingUrgent);
            for (const row of added) urgent.push({ ...row, items: [row] });
            remainingUrgent -= added.length;
            after = latest;
          }
        }
        // Keep FIFO order within each class. An ongoing alarm burst must still let chat updates through.
        const direct = priority < urgent.length && (burst < 4 || next === ordinary.length);
        burst = direct ? burst + 1 : 0;
        const chosen = direct ? urgent[priority++] : ordinary[next++];
        if (chosen) await this.deliverGroup(chosen, roster, timedOut);
      }
    });
  }
  private async deliverGroup(
    item: DeliveryGroup,
    roster: ReturnType<typeof rosterOnce>,
    timedOut: Map<string, string>,
  ) {
    try {
      // The groups were read before any was sent, and a send takes a while.
      const pending = () => item.items.every((row) => this.store.notifications.isPending(row.id));
      item.items = item.items.filter((row) => this.store.notifications.isPending(row.id));
      const user = this.store.accounts.getUser(item.user_id);
      if (!user || !allowedIdentity(this.config, user)) return;
      // Security alerts and reminders are never batched, so the group payload carries their kind.
      const { kind, held } = JSON.parse(item.payload) as { kind?: string; held?: boolean };
      const security = kind === "security";
      // A reminder is a person's own request for an exact moment. It is about no assistant or chat,
      // and only one someone else set waits out quiet hours.
      const direct = security || kind === "reminder";
      if (
        !security &&
        !(kind === "reminder" && !held) &&
        inQuietHours(this.store.personalState.preferences(item.user_id).notifications)
      )
        return;
      // An assistant made private after this was queued, held by quiet hours or a digest, stays with its owner.
      // News the person is reading in the chat, or already read there on any device, needs no alert.
      if (!direct)
        item.items = item.items.filter((row) => {
          const { botId } = JSON.parse(row.payload) as { botId?: string };
          const due =
            visibleTo(this.store, botId, item.user_id) &&
            !this.store.notifications.seenInChat(row.id);
          if (!due) this.store.notifications.finishDelivery(row.id, "suppressed");
          return due;
        });
      if (!item.items.length) return;
      // Rebuild the frozen membership's display after revocation, preserving its
      // tag and each endpoint's delivery receipts without exposing removed titles.
      type StoredPayload = {
        title: string;
        body: string;
        kind?: string;
        botId?: string;
        url?: string;
        tag?: string;
        [key: string]: unknown;
      };
      const original = JSON.parse(item.payload) as StoredPayload;
      const itemPayloads = item.items.map((row) => JSON.parse(row.payload) as StoredPayload);
      const display =
        original.url === "/?view=today" ? { ...original, ...digestCopy(itemPayloads) } : original;
      // The person's app badge as of this delivery, including what it is about to tell them.
      const badge = badgeFor(await roster(), this.store, item.user_id, itemPayloads);
      // Every payload carries the hashed account marker so the iOS app and notification service extension
      // match it to the signed-in account and refuse actions for another account; the web service worker
      // ignores `account` (browser subscriptions rebind on sign-in, guarded by `target.held()`).
      const accountBody: Record<string, unknown> = {
        ...display,
        ...(badge === undefined ? {} : { badge }),
        account: accountMarker(item.user_id),
      };
      const accountPayload = JSON.stringify(accountBody);
      const subscriptions = this.send ? this.store.notifications.subscriptions(item.user_id) : [];
      const devices =
        this.sendApns && this.config.apns
          ? this.store.devices.nativeDevices(item.user_id, this.config.apns.environment)
          : [];
      // Keep undelivered events durable until this person has a subscription.
      if (!subscriptions.length && !devices.length) return;
      let failed: string | undefined;
      let nextRetry = Infinity,
        mostAttempts = 0;
      const notifications = this.store.notifications;
      // A send can take a while; an assistant made private meanwhile stops the rest of this
      // delivery before its frozen payload reaches another endpoint. The next pass drops it.
      // Reading the chat on one device meanwhile likewise stops the alert reaching the others.
      const stillVisible = () =>
        item.items.every((row) => {
          if (direct) return true;
          const { botId } = JSON.parse(row.payload) as { botId?: string };
          return (
            visibleTo(this.store, botId, item.user_id) &&
            !this.store.notifications.seenInChat(row.id)
          );
        });
      let revoked = false;
      const sendBadge = badge === undefined ? undefined : this.sendBadge;
      const webDevices = this.store.notifications.subscriptionDevices(item.user_id);
      const targets: DeliveryTarget[] = [
        ...subscriptions.map((subscription): DeliveryTarget => {
          const deviceId = webDevices.get(subscription.endpoint);
          return {
            endpoint: subscription.endpoint,
            ...(deviceId !== undefined ? { deviceId } : {}),
            held: () =>
              this.store.notifications.hasSubscription(item.user_id, subscription.endpoint),
            deliver: async () => {
              await this.send!(subscription, accountPayload);
            },
            channel: this.webPush,
            dead: webPushDead,
            drop: () => this.store.notifications.unsubscribe(item.user_id, subscription.endpoint),
            describe: (error) =>
              `Web Push ${(error as { statusCode?: number }).statusCode ?? "error"}: ${error instanceof Error ? error.message : String(error)}`,
          };
        }),
        ...devices.map((device): DeliveryTarget => ({
          endpoint: `apns:${device.environment}:${device.token}`,
          deviceId: device.deviceId,
          held: () => this.holdsDevice(item.user_id, device),
          deliver: async () => {
            await this.sendApns!(device, accountPayload);
          },
          channel: this.apns,
          dead: isDeadApnsToken,
          drop: () =>
            this.store.devices.removeNativeDeviceToken(
              item.user_id,
              device.deviceId,
              device.token,
              device.environment,
            ),
          describe: (error) => {
            const apns = error instanceof ApnsError ? error : undefined;
            return `APNs ${apns?.apnsStatus ?? "error"}: ${apns?.reason ?? (error instanceof Error ? error.message : String(error))}`;
          },
          ...(sendBadge
            ? {
                quiet: async () => {
                  await sendBadge(device, badge!);
                },
              }
            : {}),
        })),
      ];
      const marked = (endpoint: string) =>
        item.items.every((row) => this.store.notifications.delivered(row.id, endpoint));
      // "sent" covers an earlier pass; a dead endpoint is recorded apart so it never counts as reached.
      const attempt = async (
        target: DeliveryTarget,
      ): Promise<"sent" | "done" | "dead" | "failed" | "revoked"> => {
        if (marked(target.endpoint)) return "sent";
        if (marked(skippedEndpoint(target.endpoint)) || marked(deadEndpoint(target.endpoint)))
          return "done";
        if (!pending() || !stillVisible()) {
          revoked = true;
          return "revoked";
        }
        // The recipient lost this endpoint since the targets were read: nothing of theirs goes there.
        if (!target.held()) {
          for (const row of item.items)
            this.store.notifications.markDelivered(row.id, deadEndpoint(target.endpoint));
          return "dead";
        }
        const firstItem = item.items[0];
        if (!firstItem) return "done";
        const previous = notifications.endpointRetry(firstItem.id, target.endpoint);
        const attempts = previous?.attempts ?? 0;
        mostAttempts = Math.max(mostAttempts, attempts);
        if (attempts >= maxDeliveryAttempts) {
          failed ??= "Endpoint retry limit reached";
          return "failed";
        }
        if (previous && firstItem.next_attempt !== 0 && previous.at > Date.now()) {
          failed ??= "Waiting for endpoint retry";
          nextRetry = Math.min(nextRetry, previous.at);
          return "failed";
        }
        // Skip an endpoint that already timed out in this pass so later items do not stack timeouts.
        const priorTimeout = timedOut.get(target.endpoint);
        if (priorTimeout !== undefined) {
          failed = priorTimeout;
          nextRetry = Math.min(nextRetry, Date.now() + 2000);
          return "failed";
        }
        try {
          await target.deliver();
          const shownTag =
            target.endpoint.startsWith("apns:") && typeof display.tag === "string"
              ? display.tag
              : undefined;
          for (const row of item.items)
            this.store.notifications.markDelivered(row.id, target.endpoint, shownTag);
          target.channel.success();
          return "sent";
        } catch (error) {
          if (target.dead(error)) {
            target.drop();
            for (const row of item.items)
              this.store.notifications.markDelivered(row.id, deadEndpoint(target.endpoint));
            return "dead";
          }
          failed = target.describe(error);
          const count = attempts + 1;
          mostAttempts = Math.max(mostAttempts, count);
          const at = Date.now() + Math.min(3600000, 1000 * 2 ** count);
          // Keep the frozen group's endpoint history in sync even across a restart.
          this.store.transaction(() => {
            for (const row of item.items)
              notifications.recordFailure(row.id, target.endpoint, count, at);
          });
          if (count < maxDeliveryAttempts) nextRetry = Math.min(nextRetry, at);
          if (isTimeoutError(error)) timedOut.set(target.endpoint, failed);
          target.channel.failure(failed);
          return "failed";
        }
      };
      // Left quiet because the person is using another device: an iPhone still gets the new badge.
      // The badge is a courtesy, so its failure is never retried; a dead token is still dropped.
      const skip = async (target: DeliveryTarget) => {
        if (
          marked(target.endpoint) ||
          marked(skippedEndpoint(target.endpoint)) ||
          marked(deadEndpoint(target.endpoint)) ||
          !target.held()
        )
          return;
        try {
          await target.quiet?.();
        } catch (error) {
          if (target.dead(error)) target.drop();
          else this.clears.failure(error);
        }
        for (const row of item.items)
          this.store.notifications.markDelivered(row.id, skippedEndpoint(target.endpoint));
      };
      // Only the devices the person is using get the alert, when one of them can take it. With none in
      // use, or none of those reachable, every device does, as before. Security alerts reach every
      // device, since the one in use could be the one the alert is about, and so do reminders, which
      // must not be missed because of a stale sense of which device is in use.
      const active = direct ? new Set<string>() : this.store.devices.activeDevices(item.user_id);
      const focusedSet = new Set(
        targets.filter((target) => target.deviceId !== undefined && active.has(target.deviceId)),
      );
      const focused = [...focusedSet];
      const remaining = targets.filter((target) => !focusedSet.has(target));
      const focusedOutcomes = await Promise.all(focused.map((target) => attempt(target)));
      const reached = focusedOutcomes.includes("sent");
      if (!revoked && remaining.length) {
        if (reached) await Promise.all(remaining.map((target) => skip(target)));
        else await Promise.all(remaining.map((target) => attempt(target)));
      }
      if (revoked) return;
      let abandoned = 0;
      for (const row of item.items) {
        if (failed === undefined) this.store.notifications.finishDelivery(row.id);
        else if (Number.isFinite(nextRetry))
          notifications.deferDelivery(
            row.id,
            Math.max(row.attempts, mostAttempts),
            nextRetry,
            failed.slice(0, 300),
          );
        else if (notifications.retryDelivery(row.id, maxDeliveryAttempts, failed.slice(0, 300)))
          abandoned++;
      }
      if (abandoned)
        this.log.warn(
          { notifications: abandoned, error: failed },
          `Gave up delivering notifications after ${maxDeliveryAttempts} attempts`,
        );
    } catch (error) {
      // One malformed notification must never block delivery of everything queued after it.
      const message =
        `Delivery error: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300);
      let abandoned = 0;
      for (const row of item.items)
        if (this.store.notifications.retryDelivery(row.id, row.attempts + 1, message)) abandoned++;
      this.log.error(
        { error: safeError(error), notifications: item.items.length, abandoned },
        "Could not deliver a notification",
      );
    }
  }
  /** Whether the person still holds this device: signing out or another account's sign-in ends that. */
  private holdsDevice(userId: string, device: NativeDevice) {
    return this.store.devices
      .nativeDevices(userId, device.environment)
      .some((now) => now.deviceId === device.deviceId && now.token === device.token);
  }
  /** Removes notifications read in one place from the person's other iPhones and iPads, and lowers their badge. */
  private async clearRead() {
    if (!this.sendClear || !this.config.apns) return;
    const environment = this.config.apns.environment;
    const roster = rosterOnce(this.runtime);
    const byDevice = new Map<
      string,
      {
        device?: NativeDevice;
        userId: string;
        tags: string[];
        rows: { id: string; endpoint: string }[];
      }
    >();
    const devicesByUser = new Map<string, NativeDevice[]>();
    for (const row of this.store.notifications.readOnDevices()) {
      // A device left quiet showed nothing to remove, only a badge to lower.
      const skipped = row.endpoint.startsWith("skipped:");
      const endpoint = skipped ? row.endpoint.slice("skipped:".length) : row.endpoint;
      let userDevices = devicesByUser.get(row.user_id);
      if (!userDevices) {
        userDevices = this.store.devices.nativeDevices(row.user_id, environment);
        devicesByUser.set(row.user_id, userDevices);
      }
      const device = userDevices.find(
        (candidate) => `apns:${candidate.environment}:${candidate.token}` === endpoint,
      );
      // A phone that changed hands can have rows for both people.
      const key = `${row.user_id} ${endpoint}`;
      const entry: {
        device?: NativeDevice;
        userId: string;
        tags: string[];
        rows: { id: string; endpoint: string }[];
      } = byDevice.get(key) ?? {
        ...(device !== undefined ? { device } : {}),
        userId: row.user_id,
        tags: [],
        rows: [],
      };
      byDevice.set(key, entry);
      entry.rows.push({ id: row.outbox_id, endpoint: row.endpoint });
      // The device that read the chat already cleared its own notifications.
      if (!skipped && device && device.deviceId !== row.reader) entry.tags.push(row.tag);
    }
    for (const entry of byDevice.values()) {
      // Read first, so that nothing waits between seeing who holds the device and sending to it.
      const badge = entry.device && badgeFor(await roster(), this.store, entry.userId);
      const device =
        entry.device && this.holdsDevice(entry.userId, entry.device) ? entry.device : undefined;
      // iOS throttles background pushes and drops them for a closed app, so a failed clear is
      // not retried. Opening the chat on that device clears the rest.
      if (device && entry.tags.length)
        try {
          // Newest first, so the ones most likely still on screen fit.
          // The read lowered the person's badge on every device, including this closed one.
          await this.sendClear(device, [...new Set([...entry.tags].reverse())], badge);
          this.clears.success();
        } catch (error) {
          this.clears.failure(error);
        }
      else if (device && this.sendBadge && badge !== undefined)
        try {
          await this.sendBadge(device, badge);
          this.clears.success();
        } catch (error) {
          this.clears.failure(error);
        }
      for (const row of entry.rows) this.store.notifications.markCleared(row.id, row.endpoint);
    }
  }
}
