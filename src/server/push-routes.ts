import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Runtime } from "../shared/types.js";
import { apiRoute } from "./api-route.js";
import { sessionHash, signedIn } from "./auth.js";
import { deviceIdleMs, deviceIdPattern } from "../shared/device-activity.js";
import { assistantNotFoundError, visibleTo } from "./bot-access.js";
import type { Config } from "./config.js";
import { httpError } from "./http-error.js";
import type { LiveActivities } from "./live-activity.js";
import { MAX_PUSH_ENDPOINT_LENGTH, validatePushEndpointUrl } from "./notifications.js";
import { apnsToken, id } from "./schemas.js";
import type { Store } from "./store.js";
import { isValidIanaTimezone } from "../shared/main-assistant.js";

/** Web Push subscriptions, native APNs devices and the aggregate Live Activity, with their test pushes. */
export function installPushRoutes(
  app: FastifyInstance,
  collaborators: {
    config: Config;
    runtime: Runtime;
    store: Store;
    /** The background worker's Live Activities, which exist once the worker does; handlers run after that. */
    live: () => LiveActivities;
  },
) {
  const { config, runtime, store, live } = collaborators;
  const deviceId = z
    .string()
    .regex(deviceIdPattern, "deviceId must be a UUID")
    .transform((value) => value.toLowerCase());
  const pushEndpoint = z
    .string()
    .url()
    .max(MAX_PUSH_ENDPOINT_LENGTH)
    .superRefine((value, ctx) => {
      try {
        validatePushEndpointUrl(value);
      } catch (error) {
        ctx.addIssue({
          code: "custom",
          message: error instanceof Error ? error.message : "Invalid push subscription endpoint.",
        });
      }
    });
  const endpoint = z.object({ endpoint: pushEndpoint, deviceId: deviceId.optional() }).strict();
  // A client that names its installation attaches it to its own registration while checking it,
  // so subscriptions made before device IDs existed join routing without another request.
  apiRoute(
    app,
    "POST /push/subscriptions/status",
    { body: endpoint },
    async (req, { endpoint, deviceId }) => {
      const userId = signedIn(req).id,
        registered = store.notifications.hasSubscription(userId, endpoint);
      if (registered && deviceId)
        store.notifications.attachSubscriptionDevice(userId, endpoint, deviceId);
      // Browsers check on every visit, which claims the subscription for the sign-in using it now.
      if (registered) store.accounts.bindSubscription(userId, endpoint, sessionHash(req));
      return { registered };
    },
  );
  // BEGIN device activity
  // A heartbeat from the installation its person is using now, on any screen. A notification then
  // goes only to such installations; see BackgroundWorker.deliver.
  const activity = z
    .object({
      deviceId,
      state: z.enum(["active", "inactive"]),
      idleMs: z
        .number()
        .int()
        .min(0)
        .max(deviceIdleMs - 1)
        .optional(),
      // The device's own zone, for showing this member times. An unknown one is ignored, not refused.
      timezone: z.string().max(100).optional(),
    })
    .strict();
  apiRoute(app, "PUT /devices/activity", { body: activity }, async (req, body) => {
    store.devices.deviceActivity(
      signedIn(req).id,
      sessionHash(req),
      body.deviceId,
      req.nativeSessionHash ? "ios" : "web",
      body.state,
      body.idleMs ?? 0,
    );
    if (body.timezone && isValidIanaTimezone(body.timezone))
      store.reminders.setTimezone(signedIn(req).id, body.timezone);
    return { ok: true };
  });
  // END device activity
  const subscription = z.object({
    endpoint: pushEndpoint,
    keys: z.object({
      p256dh: z.string().min(1).max(1000),
      auth: z.string().min(1).max(1000),
    }),
    deviceId: deviceId.optional(),
  });
  const webPush = {
    before: async () => {
      if (!config.vapidPublicKey) throw httpError(409, "Web Push is not configured");
    },
  };
  apiRoute(
    app,
    "POST /push/subscriptions",
    { ...webPush, body: subscription },
    async (req, { deviceId, ...input }) => {
      const userId = signedIn(req).id;
      store.notifications.subscribe(userId, input, deviceId);
      store.accounts.bindSubscription(userId, input.endpoint, sessionHash(req));
      return { ok: true };
    },
  );
  apiRoute(
    app,
    "POST /push/test",
    { ...webPush, body: z.object({ botId: id }) },
    async (req, { botId }) => {
      const eventId = crypto.randomUUID();
      store.notifications.queueNotification(eventId, signedIn(req).id, {
        title: "WildBots test",
        body: "Push delivery is connected.",
        url: `/?bot=${encodeURIComponent(botId)}`,
        tag: eventId,
      });
      return {
        ok: true,
        detail:
          "Queued for this person only. Physical phone delivery requires installed-app verification.",
      };
    },
  );
  apiRoute(
    app,
    "DELETE /push/subscriptions",
    { body: z.object({ endpoint: pushEndpoint }) },
    async (req, { endpoint }) => {
      store.notifications.unsubscribe(signedIn(req).id, endpoint);
      return { ok: true };
    },
  );
  const nativeSession = (req: FastifyRequest, message: string) => {
    if (!req.nativeSessionHash) throw httpError(403, message);
    return req.nativeSessionHash;
  };
  const nativePush = (req: FastifyRequest) => {
    const session = nativeSession(req, "Native device registration requires native sign-in");
    if (!config.apns)
      throw httpError(409, "Apple push notifications are not configured on this host");
    return { session, apns: config.apns };
  };
  const requireNativePush = {
    before: async (req: FastifyRequest) => {
      nativePush(req);
    },
  };
  apiRoute(app, "GET /native/push/config", {}, async () => ({
    available: !!config.apns,
    environment: config.apns?.environment,
  }));
  apiRoute(
    app,
    "PUT /native/push/device",
    {
      ...requireNativePush,
      body: z.object({ deviceId, token: apnsToken }).strict(),
    },
    async (req, body) => {
      const { session, apns } = nativePush(req);
      store.devices.registerNativeDevice(
        signedIn(req).id,
        session,
        body.deviceId,
        body.token.toLowerCase(),
        apns.environment,
      );
      return { ok: true };
    },
  );
  apiRoute(
    app,
    "DELETE /native/push/device",
    {
      before: async (req) => {
        nativeSession(req, "Native device registration requires native sign-in");
      },
      body: z.object({ deviceId }).strict(),
    },
    async (req, body) => {
      store.devices.removeNativeDevice(signedIn(req).id, body.deviceId);
      return { ok: true };
    },
  );
  apiRoute(app, "GET /native/live-activity", {}, async (req) => {
    const session = nativeSession(req, "Live Activities require native sign-in");
    const { deviceId: queryDeviceId, local } = z
      .object({ deviceId: deviceId.optional(), local: z.literal("1").optional() })
      .strict()
      .parse(req.query);
    const userId = signedIn(req).id;
    const context = queryDeviceId
      ? store.devices.liveActivityContext(userId, session, queryDeviceId)
      : undefined;
    // The app asks just before starting its own activity after a send; a pushed start would duplicate it.
    if (queryDeviceId && local)
      store.devices.liveActivityStartedLocally(userId, session, queryDeviceId, Date.now());
    return {
      available: !!config.apns,
      state: await live().state(userId, context, context?.lastState),
    };
  });
  const accountScope = z.string().regex(/^[A-Za-z0-9_-]{4,1024}$/);
  /** The app's scope names its server address and account. Another account's would label this person's activity as someone else's. */
  const requireOwnScope = (scope: string | undefined, userId: string) => {
    if (
      scope !== undefined &&
      !Buffer.from(scope, "base64url").toString("utf8").endsWith(`|${userId}`)
    )
      throw httpError(
        400,
        "This Live Activity registration names a different account. Sign in again.",
      );
  };
  // An app woken in the background for a pushed activity has no account loaded yet; it sends the activity's scope instead.
  const liveActivity = z
    .object({
      deviceId,
      token: apnsToken,
      botIds: z.array(id).max(10).default([]),
      scope: accountScope.optional(),
    })
    .strict();
  apiRoute(
    app,
    "PUT /native/live-activity",
    { ...requireNativePush, body: liveActivity },
    async (req, body) => {
      const { session, apns } = nativePush(req);
      const userId = signedIn(req).id,
        armedAt = Date.now();
      requireOwnScope(body.scope, userId);
      const armed = [...new Set(body.botIds)].filter((botId) => visibleTo(store, botId, userId));
      // The next worker pass replays the current state; a runtime outage must not fail a saved registration.
      store.devices.registerLiveActivity(
        userId,
        session,
        body.deviceId,
        body.token.toLowerCase(),
        apns.environment,
        armed,
        armedAt,
      );
      return { ok: true };
    },
  );
  apiRoute(
    app,
    "DELETE /native/live-activity",
    {
      before: async (req) => {
        nativeSession(req, "Live Activities require native sign-in");
      },
      body: z.object({ deviceId, token: apnsToken }).strict(),
    },
    async (req, body) => {
      store.devices.dismissLiveActivity(signedIn(req).id, body.deviceId, body.token.toLowerCase());
      return { ok: true };
    },
  );
  // iOS 18 push-to-start: the server starts the activity when work begins away from this device.
  const liveActivityStart = z.object({ deviceId, token: apnsToken, scope: accountScope }).strict();
  apiRoute(
    app,
    "PUT /native/live-activity/start",
    { ...requireNativePush, body: liveActivityStart },
    async (req, body) => {
      const { session, apns } = nativePush(req);
      const userId = signedIn(req).id;
      requireOwnScope(body.scope, userId);
      store.devices.registerLiveActivityStart(
        userId,
        session,
        body.deviceId,
        body.token.toLowerCase(),
        apns.environment,
        body.scope,
      );
      return { ok: true };
    },
  );
  apiRoute(
    app,
    "DELETE /native/live-activity/start",
    {
      before: async (req) => {
        nativeSession(req, "Live Activities require native sign-in");
      },
      body: z.object({ deviceId }).strict(),
    },
    async (req, body) => {
      store.devices.removeLiveActivityStart(signedIn(req).id, body.deviceId);
      return { ok: true };
    },
  );
  apiRoute(
    app,
    "POST /native/push/test",
    { ...requireNativePush, body: z.object({ botId: id }).strict() },
    async (req, { botId }) => {
      if (!(await runtime.listBots()).some((bot) => bot.id === botId))
        throw assistantNotFoundError();
      const eventId = crypto.randomUUID();
      store.notifications.queueNotification(eventId, signedIn(req).id, {
        title: "WildBots test",
        body: "Push delivery is connected.",
        url: `/?bot=${encodeURIComponent(botId)}`,
        tag: eventId,
      });
      return {
        ok: true,
        detail: "Queued for this person. Confirm delivery on the signed-in physical device.",
      };
    },
  );
}
