import { createGoogleConnections, type GoogleConnections } from "./google/connections.js";
import { installGoogleRoutes } from "./google/routes.js";
import Fastify, { type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import staticFiles from "@fastify/static";
import websocket from "@fastify/websocket";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { HarnessOption, RequireCapability, Runtime } from "../shared/types.js";
import type { Config } from "./config.js";
import { Store } from "./store.js";
import { installAuth, signedIn } from "./auth.js";
import { installBotAccess, redactAgents, visibleTo } from "./bot-access.js";
import { installBotRoutes, BotDirectory } from "./bot-routes.js";
import { installConversationRoutes } from "./conversation-routes.js";
import { installQueueRoutes } from "./queue-routes.js";
import { installPushRoutes } from "./push-routes.js";
import { installSessionRoutes } from "./session-routes.js";
import { recheckStreams } from "./event-stream.js";
import { BackgroundWorker } from "./notifications.js";
import type { ApnsSender } from "./apns.js";
import type { LiveActivitySender } from "./live-activity.js";
import { installIntegrationsRoutes } from "./integrations.js";
import { installVaultRoutes } from "./vault.js";
import { registerVoiceRoutes } from "./voice.js";
import { installTalkRoutes } from "./talk.js";
import { installDiscoveryRoutes } from "./discovery.js";
import { installAccountUsageRoutes } from "./account-usage.js";
import { isHouseholdAdmin, sharedSignInAdmin } from "./shared-sign-in.js";
import { secureCookie } from "./sign-in.js";
import { installExperienceRoutes } from "./experience.js";
import { installTodayRoutes } from "./today.js";
import { installComputerRoutes, type Terminals } from "./computer.js";
import { SystemTerminal } from "./terminal.js";
import { installMacLink, MAX_FRAME } from "./mac-link.js";
import { installCollaborationRoutes } from "./collaboration.js";
import { installRoutineRoutes } from "./routine-routes.js";
import { installMemoryRoutes } from "./memory-routes.js";
import { installTaskRoutes } from "./task-routes.js";
import { installReminderRoutes } from "./reminder-routes.js";
import { installListRoutes } from "./list-routes.js";
import { installConfirmationRoutes } from "./confirmation-routes.js";
import { installDeliverableRoutes } from "./deliverables.js";
import { installChannelRoutes } from "./channel-routes.js";
import { installBootstrapRoutes, visiblePreferences } from "./bootstrap-routes.js";
import { installMainAssistantRoutes } from "./main-assistant.js";
import { installClientErrorRoutes } from "./client-errors.js";
import { installEventRoutes } from "./event-routes.js";
import { installSnapshotInvalidation, runtimeSnapshots } from "./runtime-snapshot.js";
import { GroupWatch } from "./group-watch.js";
import { GroupCatalogWatch } from "./group-catalog-watch.js";
import { loggerOptions } from "./logging.js";
import { EventLoopMonitor, installRequestLog, type EventLoopHistogram } from "./request-log.js";
import { errorHandler, httpError } from "./http-error.js";
import {
  defaultMetadataProbe,
  HealthMonitor,
  installHealthRoutes,
  type MetadataProbe,
  type StatFs,
} from "./health.js";
import type { AccountProbe } from "./isolation.js";
import { chromeSandbox } from "./harness/chrome-sandbox.js";
import { installEtags } from "./etag.js";
import { installCompression } from "./compression.js";
import { installSecurityHeaders } from "./security-headers.js";
import { installInlineUi } from "./inline-ui.js";
import {
  immutableCacheControl,
  isHashedAsset,
  isPreviousAsset,
  mustRevalidate,
  previousAssetFile,
  readPreviousAssets,
} from "./static-cache.js";
import { isApiRequest, routePattern } from "./route-path.js";
import { MAX_UPLOAD_BYTES } from "../shared/uploads.js";
import {
  DirectRoutes,
  installDirectRouteGate,
  loadDirectIdentity,
  type DirectAddress,
} from "./direct-routes.js";
import { apiRoute } from "./api-route.js";
import { makeManagedScope } from "./effect-support.js";
import { installShutdown } from "./shutdown.js";
import { installProviderAccountRoutes } from "./provider-account-routes.js";
import type { ProviderAccountsService } from "./provider-accounts.js";

/**
 * Builds the app: plugins and hooks, the collaborators routes share, each route group's install,
 * the built client and the background work. Route groups live in their own modules.
 */
export async function createApp(
  config: Config,
  runtime: Runtime,
  options: {
    store?: Store;
    background?: boolean;
    verifyGoogle?: Parameters<typeof installAuth>[3];
    sendApns?: ApnsSender;
    sendLiveActivity?: LiveActivitySender;
    logStream?: { write(line: string): void };
    clientRoot?: string;
    /** The file the deploy tooling writes to name the previous release's assets; tests name theirs. Without a clientRoot it is dist/previous-release.json. */
    previousRelease?: string;
    metadataProbe?: MetadataProbe;
    /** Starts a program as an assistant's account for readiness; tests choose the result. */
    isolationProbe?: AccountProbe;
    /** Measures free disk space for readiness; tests choose the result. */
    statfs?: StatFs;
    /** Replaces Node's event-loop delay histogram; tests choose the delays it holds. */
    eventLoopHistogram?: EventLoopHistogram;
    /** Replaces interface discovery for direct routes, so tests choose the addresses. */
    directAddresses?: () => DirectAddress[];
    /** The native harnesses new assistants can use, for `/api/bootstrap`. */
    probeHarnesses?: () => Promise<HarnessOption[]>;
    /** Closes what the runtime's turns use, such as the WildBots MCP server, once the runtime has closed. */
    closeServices?: () => Promise<void>;
    /** Model provider sign-ins and keys for native harnesses. Without it the routes answer 409. */
    providerAccounts?: ProviderAccountsService;
    /** Household members' Google connections; the WildBots MCP server's tools share it. */
    google?: GoogleConnections;
    /** Replaces the host system terminal bridge, so tests choose supervisor availability. */
    terminals?: Terminals;
  } = {},
) {
  const store = options.store ?? new Store(config.database);
  const app = Fastify({
    ...loggerOptions(config.logLevel ?? "silent", options.logStream),
    bodyLimit: 1024 * 1024,
    trustProxy: false,
    routerOptions: { maxParamLength: 8192 },
  });
  installShutdown(app);
  store.transcripts.searchIndex.reportTo(app.log);
  const preCloseHandlers: (() => void | Promise<void>)[] = [];
  // Run before @fastify/websocket closes sockets with no code or reason, so direct listeners
  // stop accepting first and WebSocket clients receive explicit 1001 restart close frames.
  app.addHook("preClose", async () => {
    for (const drain of preCloseHandlers) await drain();
  });
  installRequestLog(app);
  // Every registered route, so tests can prove each one is gated rather than sample a few.
  const routes: { method: string; url: string }[] = [];
  app.addHook("onRoute", (route) => {
    for (const method of [route.method].flat()) routes.push({ method, url: route.url });
  });
  // Before authentication, so a direct listener refuses anything but the native bearer API first.
  installDirectRouteGate(app);
  installSecurityHeaders(app, config.origin);
  installInlineUi(app);
  installEtags(app);
  await app.register(cookie);
  // Large enough for a linked Mac's file read or screenshot. Every other socket refuses frames over
  // 256 KiB itself; see socketFrameLimit.
  await app.register(websocket, { options: { maxPayload: MAX_FRAME } });
  await app.register(multipart, {
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  });
  await installAuth(app, store, config, options.verifyGoogle);
  const roster = installBotAccess(app, store, runtime, undefined, {
    canRetryPendingDeletion: (req) => Boolean(req.user && isHouseholdAdmin(config, req.user.email)),
  });
  app.setErrorHandler(errorHandler({ production: config.production }));
  // Asked of the runtime the assistant runs on. A route that acts on no assistant passes undefined, for the default runtime.
  const requireCapability: RequireCapability = async (key, botId) => {
    const cap = (await runtime.capabilities(botId))[key];
    if (!cap?.supported) throw httpError(409, cap?.reason ?? `${key} is unavailable`);
  };
  const directory = new BotDirectory(runtime, store, sharedSignInAdmin({ store, config }));
  app.get("/api/health", async () => ({ ok: true }));
  // Listeners open in start(), after the primary origin listens; until then the app is told of none.
  const directRoutes =
    config.directRoutes &&
    new DirectRoutes(
      config.directRoutes,
      loadDirectIdentity(config.directRoutes.stateDirectory, app.log),
      (req, res) => app.routing(req, res),
      app.log,
      options.directAddresses,
    );
  if (directRoutes) preCloseHandlers.push(() => directRoutes.stopAccepting());
  apiRoute(app, "GET /native/routes", {}, async () => ({ routes: directRoutes?.routes() ?? [] }));
  installClientErrorRoutes(app);
  const canManageIntegrations = (req: FastifyRequest) =>
    isHouseholdAdmin(config, signedIn(req).email);
  await installIntegrationsRoutes(app, runtime, {
    origin: config.origin,
    secureCookies: secureCookie(config),
    canManage: canManageIntegrations,
    visible: (botId, userId) => visibleTo(store, botId, userId),
    isPersonalOwned: (botId, userId) => {
      const pres = store.presentations.presentation(botId);
      return pres.shared === false && pres.ownerId === userId;
    },
  });
  installGoogleRoutes(app, {
    config,
    store,
    google: options.google ?? createGoogleConnections(store),
    canManageHousehold: canManageIntegrations,
  });
  installProviderAccountRoutes(app, {
    ...(options.providerAccounts ? { service: options.providerAccounts } : {}),
    canManageHousehold: canManageIntegrations,
  });
  const terminals = options.terminals ?? new SystemTerminal(config.computerTerminal);
  const computer = await installComputerRoutes(app, config, store, runtime, terminals);
  preCloseHandlers.push(() => computer.beginClose());
  const macs = installMacLink(app, config, store);
  preCloseHandlers.push(() => macs.close());
  await installExperienceRoutes(app, runtime, store, roster);
  installTodayRoutes(app, runtime, store, roster);
  await installDiscoveryRoutes(app, runtime, store, roster, {
    canManageHousehold: canManageIntegrations,
  });
  await installAccountUsageRoutes(app, runtime, store, {
    ...(options.providerAccounts ? { providerAccounts: options.providerAccounts } : {}),
    canManageHousehold: canManageIntegrations,
  });
  const collaboration = await installCollaborationRoutes(app, runtime, store, roster);
  const groups = new GroupWatch(runtime);
  app.addHook("onResponse", async (req, reply) => {
    if (req.method === "GET" || req.method === "HEAD" || reply.statusCode >= 400) return;
    const roomId = (req.params as { roomId?: string } | undefined)?.roomId;
    const pattern = routePattern(req);
    if (
      roomId &&
      pattern &&
      (pattern === "/api/groups/:roomId" || pattern.startsWith("/api/groups/:roomId/"))
    )
      groups.notify(roomId);
  });
  const catalogs = collaboration.catalogRead && new GroupCatalogWatch(collaboration.catalogRead);
  await installVaultRoutes(app, runtime, { canManageHousehold: canManageIntegrations });
  await registerVoiceRoutes(app, runtime, {
    visible: (botId, userId) => visibleTo(store, botId, userId),
    redact: async (message, userId) => (await redactAgents(store, roster, userId)).message(message),
  });
  const snapshot = runtimeSnapshots(runtime);
  installBootstrapRoutes(app, {
    roster,
    config,
    runtime,
    store,
    directory,
    snapshot,
    ...(options.probeHarnesses ? { probeHarnesses: options.probeHarnesses } : {}),
  });
  installMainAssistantRoutes(app, {
    runtime,
    store,
    requireCapability,
    preferences: (userId) => visiblePreferences(store, userId),
  });
  installBotRoutes(app, {
    runtime,
    store,
    roster,
    directory,
    requireCapability,
    canManageHousehold: canManageIntegrations,
  });
  const streams = new Set<() => void>();
  const conversations = installConversationRoutes(app, {
    config,
    runtime,
    store,
    roster,
    streams,
    requireCapability,
  });
  installQueueRoutes(app, { store, runtime, roster, requireCapability });
  installTalkRoutes(app, {
    runtime,
    store,
    roster,
    directory,
    requireCapability,
    send: conversations.send,
  });
  installSnapshotInvalidation(app, snapshot);
  installEventRoutes(app, {
    config,
    runtime,
    store,
    roster,
    directory,
    snapshot,
    room: collaboration.room,
    groups,
    ...(catalogs ? { catalogs } : {}),
    streams,
  });
  installRoutineRoutes(app, {
    config,
    runtime,
    store,
    roster,
    requireCapability,
    canManageHousehold: canManageIntegrations,
  });
  installMemoryRoutes(app, { store, memory: store.memory, roster });
  installTaskRoutes(app, { runtime, store });
  installReminderRoutes(app, { config, store });
  installListRoutes(app, { store });
  installConfirmationRoutes(app, { runtime, store, roster });
  installSessionRoutes(app, { store });
  const unwatchSessions = store.accounts.onSessionEnded(() => recheckStreams(streams));
  app.addHook("onClose", async () => unwatchSessions());
  installDeliverableRoutes(app, { runtime, store, roster });
  installChannelRoutes(app, { runtime, store, roster, directory });
  // The worker owns the aggregate so a push and this read agree; handlers run after it exists.
  installPushRoutes(app, { config, runtime, store, live: () => worker.live });
  // Universal links and Handoff for the iOS app, whose bundle ID is the APNs topic. Only chat and Today
  // links open the app; sign-in and everything else stay on the web.
  app.get("/.well-known/apple-app-site-association", (_req, reply) => {
    if (!config.apns) return reply.code(404).send({ error: "Not found" });
    const appID = `${config.apns.teamId}.${config.apns.topic}`;
    return reply
      .type("application/json")
      .header("Cache-Control", "public, max-age=3600")
      .send(appleAppSiteAssociation(appID));
  });
  const clientRoot = options.clientRoot ?? resolve("dist/client");
  if (existsSync(clientRoot)) {
    // Beside the client root, so the default cannot name a different dist/ than the one the client is served from.
    const previousFile =
      options.previousRelease ??
      (options.clientRoot ? undefined : join(dirname(clientRoot), "previous-release.json"));
    const previous = previousFile
      ? readPreviousAssets(previousFile, (message) => app.log.warn(message))
      : undefined;
    const isCompressedVariantPath = (pathname: string) => /\.(br|gz)$/i.test(pathname);
    await app.register(staticFiles, {
      root: clientRoot,
      cacheControl: true,
      maxAge: "1h",
      preCompressed: true,
      allowedPath: (pathName) => !isCompressedVariantPath(pathName),
      setHeaders: (reply, path) => {
        if (mustRevalidate(clientRoot, path)) reply.header("Cache-Control", "no-cache");
        else if (isHashedAsset(clientRoot, path) || isPreviousAsset(previous, path))
          reply.header("Cache-Control", immutableCacheControl);
      },
    });
    // The iOS app's shared desktop viewer and system terminal. They hold nothing private: the app hands
    // each a ticket in the hash.
    // These handlers send without returning the reply: a returned reply is thenable, so Fastify
    // would add one more finished-watcher to every static response for nothing.
    app.get("/native/computer", (_req, reply) => {
      reply.sendFile("native-computer.html");
    });
    app.get("/native/terminal", (_req, reply) => {
      reply.sendFile("native-terminal.html");
    });
    app.setNotFoundHandler((req, reply) => {
      const pathname = req.url.split("?")[0] ?? req.url;
      if (isApiRequest(req)) reply.code(404).send({ error: "API endpoint not found" });
      else if (isCompressedVariantPath(pathname))
        reply
          .code(404)
          .header("Cache-Control", "no-store")
          .type("text/plain; charset=utf-8")
          .send("Not found");
      // A bundle a release retired, asked for by a page still running that release. The shell in its
      // place would reach the page as a script it cannot run; a 404 says plainly that the file is
      // gone, and the screen offers Reload. Not kept, since a rollback can bring the file back. A missing
      // boot.js is the same: index.html loads it as a script, and without it the app reads for itself.
      // A page that opened under the release this one replaced still asks for that release's files, so a
      // hashed one the previous release holds is sent from there, as long as the tooling names that directory.
      else if (req.url.startsWith("/assets/") || pathname === "/boot.js") {
        const retired =
          req.method === "GET" || req.method === "HEAD"
            ? previousAssetFile(previous, pathname)
            : undefined;
        if (retired) {
          req.log.info({ file: retired.name }, "Served a retired asset from the previous release");
          reply.sendFile(retired.name, retired.root);
        } else
          reply
            .code(404)
            .header("Cache-Control", "no-store")
            .type("text/plain; charset=utf-8")
            .send("Not found");
      } else reply.type("text/html").sendFile("index.html");
    });
  }
  const worker = new BackgroundWorker(
    store,
    runtime,
    config,
    undefined,
    options.sendApns,
    app.log,
    options.sendLiveActivity,
  );
  const schedulerPoll = runtime.schedulerLastSuccessfulPollAt?.bind(runtime);
  const metadataProbe = options.metadataProbe ?? defaultMetadataProbe(config);
  const health = new HealthMonitor({
    ...(schedulerPoll ? { schedulerPoll } : {}),
    store,
    worker,
    config,
    log: app.log,
    ...(metadataProbe ? { metadataProbe } : {}),
    ...(options.statfs ? { statfs: options.statfs } : {}),
    ...(options.isolationProbe ? { isolationProbe: options.isolationProbe } : {}),
    terminal: terminals,
    ...(config.production ? { sandboxProbe: chromeSandbox } : {}),
  });
  const eventLoop = new EventLoopMonitor(
    app.log,
    options.eventLoopHistogram ? { histogram: options.eventLoopHistogram } : {},
  );
  installHealthRoutes(app, health, eventLoop);
  const appScope = makeManagedScope("sequential");
  appScope.addFinalizer(() => store.close());
  if (options.closeServices) appScope.addFinalizer(() => options.closeServices?.());
  appScope.addFinalizer(() => runtime.close());
  if (options.providerAccounts) appScope.addFinalizer(() => options.providerAccounts?.close());
  appScope.addFinalizer(() => worker.stop());
  appScope.addFinalizer(() => eventLoop.stop());
  appScope.addFinalizer(() => health.stop());
  if (catalogs) appScope.addFinalizer(() => catalogs.close());
  appScope.addFinalizer(() => groups.close());
  if (directRoutes) appScope.addFinalizer(() => directRoutes.close());
  if (options.background !== false) {
    worker.start();
    const unwatchWorkerRoster = runtime.watchRoster?.(() => worker.wake());
    if (unwatchWorkerRoster) appScope.addFinalizer(unwatchWorkerRoster);
    health.start();
    eventLoop.start();
  }
  app.addHook("onClose", () => appScope.close());
  // Last of the onSend hooks: Fastify runs them in the order they were added, and the others read or
  // replace a plain body, ETags included, which name the body before it is encoded.
  installCompression(app);
  return { app, store, worker, health, eventLoop, routes, directRoutes, macs, snapshot };
}

/** The association file Apple's CDN fetches for universal links and Handoff from Safari. */
export function appleAppSiteAssociation(appID: string) {
  return {
    applinks: {
      details: [
        {
          appIDs: [appID],
          components: [
            {
              "/": "/",
              "?": { bot: "?*" },
              comment: "A chat, as notifications and the web link it",
            },
            { "/": "/", "?": { view: "today" }, comment: "Today" },
          ],
        },
      ],
    },
    activitycontinuation: { apps: [appID] },
  };
}
