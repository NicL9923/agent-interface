import type { FastifyInstance } from "fastify";
import type { Bootstrap, Bot, Capabilities, Runtime } from "../shared/types.js";
import { routePattern } from "./route-path.js";

/**
 * How long a resolved runtime read is reused. A roster notice sends every open client to bootstrap
 * within a few milliseconds, and polls and focus events arrive in clusters across household devices.
 * 1.5 s is longer than the roster stream's 1 s evaluation floor, so a read refreshed by one evaluation
 * outlives the bootstraps it triggers, and it is the longest a disconnect can go unreported to a
 * fresh bootstrap.
 */
export const SNAPSHOT_TTL_MS = 1500;
export type RuntimeSnapshot = Pick<Bootstrap, "bots" | "capabilities" | "connection">;
/** A read's start, from `begin`, which decides whether it may still publish. */
export type SnapshotRead = { startedAt: number; order: number };

// Every capability unsupported, for a runtime whose own set cannot be read. Typed by key, so a new capability
// fails to compile here until it is listed.
const unavailable = { supported: false, reason: "This assistant's runtime is unavailable." };
const runtimeUnavailable: Capabilities = {
  chat: unavailable,
  steering: unavailable,
  queueManagement: unavailable,
  uploads: unavailable,
  generatedFiles: unavailable,
  botConfiguration: unavailable,
  skills: unavailable,
  routines: unavailable,
  durableEvents: unavailable,
  idempotency: unavailable,
  imageGeneration: unavailable,
  stop: unavailable,
  avatarMetadata: unavailable,
  liveVoice: unavailable,
};

/**
 * The roster with each assistant's own runtime capabilities, read once per runtime, not once per assistant.
 */
export async function readRoster(
  runtime: Pick<Runtime, "capabilities" | "listBots" | "botDetail">,
): Promise<Bot[]> {
  // Both bootstrap modes share this read. Only omit settings if full callers can fetch them by ID.
  const bots = await runtime.listBots({ lean: !!runtime.botDetail });
  const first = new Map<string, string>();
  for (const bot of bots)
    if (bot.harness && !first.has(bot.harness)) first.set(bot.harness, bot.id);
  if (!first.size) return bots;
  const read = new Map(
    await Promise.all(
      [...first].map(
        async ([harness, botId]) =>
          [harness, await runtime.capabilities(botId).catch(() => runtimeUnavailable)] as const,
      ),
    ),
  );
  return bots.map((bot) => {
    const caps = bot.harness ? read.get(bot.harness) : undefined;
    return caps ? { ...bot, capabilities: caps } : bot;
  });
}
/** Runtime reads shared by every bootstrap and event stream. */
export function runtimeSnapshots(
  runtime: Pick<Runtime, "listBots" | "botDetail" | "capabilities" | "status">,
) {
  let snapshotRead: Promise<RuntimeSnapshot> | undefined;
  let snapshotKept: { value: RuntimeSnapshot; at: number } | undefined;
  let readsStarted = 0,
    readPublished = 0;
  const begin = (): SnapshotRead => ({ startedAt: Date.now(), order: ++readsStarted });
  const keep = (value: RuntimeSnapshot, { startedAt, order }: SnapshotRead) => {
    if (order < readPublished) return;
    readPublished = order;
    snapshotKept =
      value.connection.connected && !value.bots.some((bot) => bot.activity === "disconnected")
        ? { value, at: startedAt }
        : undefined;
    snapshotRead = undefined;
  };
  const invalidate = () => {
    readPublished = readsStarted + 1;
    snapshotKept = undefined;
    snapshotRead = undefined;
  };
  const read = (): Promise<RuntimeSnapshot> => {
    if (snapshotKept && Date.now() - snapshotKept.at < SNAPSHOT_TTL_MS)
      return Promise.resolve(snapshotKept.value);
    if (snapshotRead) return snapshotRead;
    const began = begin();
    const reading: Promise<RuntimeSnapshot> = (async () => {
      const [bots, capabilities, connection] = await Promise.all([
        readRoster(runtime),
        runtime.capabilities(),
        runtime.status(),
      ]);
      return {
        bots,
        capabilities,
        connection,
      };
    })();
    snapshotRead = reading;
    reading.then(
      (value) => {
        if (snapshotRead === reading) snapshotRead = undefined;
        keep(value, began);
      },
      () => {
        if (snapshotRead === reading) snapshotRead = undefined;
      },
    );
    return reading;
  };
  return { read, begin, keep, invalidate };
}
export type RuntimeSnapshots = ReturnType<typeof runtimeSnapshots>;

/**
 * Writes to assistants that can change the roster. Drafts, read positions, presence and uploads
 * touch only this app's own state.
 */
export const changesRoster = (path: string) =>
  path.startsWith("/api/bots") && !/\/(draft|read-position|presence|uploads)$/.test(path);

/**
 * The next bootstrap must show what this app just changed, whether or not the write succeeded.
 */
export function installSnapshotInvalidation(app: FastifyInstance, snapshot: RuntimeSnapshots) {
  app.addHook("onSend", async (req, _reply, payload) => {
    const path = routePattern(req);
    if (
      !["GET", "HEAD", "OPTIONS"].includes(req.method) &&
      (changesRoster(path) || /^\/api\/(integrations|routines|channels)(\/|$)/.test(path))
    )
      snapshot.invalidate();
    return payload;
  });
}
