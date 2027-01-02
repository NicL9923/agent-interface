import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type {
  CheckInSettings,
  HarnessOption,
  MorningBriefSettings,
  Preferences,
  PreferencesPatch,
  Runtime,
} from "../shared/types.js";
import { applyMergePatch, MERGE_PATCH } from "../shared/merge-patch.js";
import { apiRoute } from "./api-route.js";
import { isHouseholdAdmin } from "./shared-sign-in.js";
import { signedIn } from "./auth.js";
import { widgetActivity } from "./confirmation-routes.js";
import { visible, redactAgents, type Roster } from "./bot-access.js";
import { mainEligible } from "../shared/main-assistant.js";
import type { BotDirectory } from "./bot-routes.js";
import { channelsFor } from "./channel-routes.js";
import { allowedIdentity, type Config } from "./config.js";
import { httpError } from "./http-error.js";
import { safeError } from "./logging.js";
import type { RuntimeSnapshots } from "./runtime-snapshot.js";
import { id, modelFavoriteList, notifications, preferences, preferencesPatch } from "./schemas.js";
import type { Store } from "./store.js";

/**
 * This person's preferences as their clients see them: assistants they cannot see are left out,
 * and so is a main assistant that is no longer their own personal one.
 */
export function visiblePreferences(store: Store, userId: string): Preferences {
  const value = store.personalState.preferences(userId);
  // Preferences can also name assistants missing from the current runtime snapshot.
  let privateOwners: Map<string, string> | undefined;
  const sharing = (botId: string) => {
    privateOwners ??= new Map(
      store.presentations.privateBots().map(({ botId, ownerId }) => [botId, ownerId]),
    );
    const ownerId = privateOwners.get(botId);
    return ownerId ? { shared: false, ownerId } : {};
  };
  const seen = (botId: string) => visible(sharing(botId), userId);
  const main =
    value.mainBotId && mainEligible(sharing(value.mainBotId), userId) ? value.mainBotId : undefined;
  /** The saved settings plus what their routine is allowed, which lives on the routine. */
  const managed = <T extends CheckInSettings | MorningBriefSettings>(
    settings: T,
    jobs: { userId: string; botId: string; jobId: string }[],
  ): T => {
    const job = jobs.find((row) => row.userId === userId && row.botId === main);
    return {
      ...settings,
      enabled: Boolean(main) && settings.enabled,
      allowUnattendedActions:
        job !== undefined && store.nativeRoutines.get(job.jobId)?.allowUnattendedActions === true,
    };
  };
  const next: Preferences = {
    ...value,
    favorites: value.favorites.filter(seen),
    followBots: value.followBots.filter(seen),
    sections: value.sections.map((section) => ({
      ...section,
      botIds: section.botIds.filter(seen),
    })),
    ...(value.hiddenRoutineRuns
      ? { hiddenRoutineRuns: value.hiddenRoutineRuns.filter((entry) => seen(entry.botId)) }
      : {}),
    ...(value.checkIns ? { checkIns: managed(value.checkIns, store.checkIns.current()) } : {}),
    ...(value.morningBrief
      ? { morningBrief: managed(value.morningBrief, store.checkIns.currentBriefs()) }
      : {}),
  };
  if (value.defaultBotId && seen(value.defaultBotId)) next.defaultBotId = value.defaultBotId;
  else delete next.defaultBotId;
  if (main) next.mainBotId = main;
  else delete next.mainBotId;
  return next;
}

const mediaType = (header: string | undefined) => header?.split(";")[0]?.trim().toLowerCase();

/**
 * A whole-object save, as clients from before partial saves send. Each field it leaves out is cleared,
 * except the ones below, which those clients may not know. Kept exactly as it was, so their saves store
 * what they always did.
 */
function whole(previous: Preferences, value: Preferences): Preferences {
  const keep = <K extends keyof Preferences>(key: K) => {
    if (value[key] === undefined && previous[key] !== undefined) value[key] = previous[key];
  };
  keep("modelFavorites");
  keep("startPage");
  // Older clients don't know the chat style either; their saves keep this person's choice.
  keep("chatStyle");
  keep("ownBubble");
  keep("notifications");
  // Older clients don't know hidden routine runs; their saves keep this person's list.
  keep("hiddenRoutineRuns");
  keep("mainSuggestionDismissed");
  // The main assistant and its check-ins change only through their own routes, which keep the
  // runtime's routines matching, so neither an older client nor a stale copy here can change or clear them.
  const replace = <K extends keyof Preferences>(key: K) => {
    if (previous[key] !== undefined) value[key] = previous[key];
    else delete value[key];
  };
  replace("mainBotId");
  replace("checkIns");
  replace("morningBrief");
  return value;
}

/**
 * A partial save: each field it names replaces the saved one, `null` clears it, and every other field,
 * the routed ones included, keeps its saved value. Two stale copies saving different fields both land.
 */
function patched(previous: Preferences, patch: PreferencesPatch): Preferences {
  const next = applyMergePatch(previous, patch) as Preferences;
  // Merged key by key, the settings must still be whole and valid, as a whole save's are.
  if (patch.notifications) z.object({ notifications }).parse({ notifications: next.notifications });
  return next;
}

/** The client's first read, retrying the runtime connection, this person's preferences and model options. */
export function installBootstrapRoutes(
  app: FastifyInstance,
  collaborators: {
    config: Config;
    runtime: Runtime;
    store: Store;
    directory: BotDirectory;
    roster: Roster;
    snapshot: RuntimeSnapshots;
    /** The native harnesses new assistants can use. */
    probeHarnesses?: () => Promise<HarnessOption[]>;
  },
) {
  const { config, runtime, store, directory, snapshot, probeHarnesses } = collaborators;
  // Someone else's private assistant leaves this person's lists, so their saved
  // preferences stop naming it too.
  const preferencesFor = (userId: string): Preferences => visiblePreferences(store, userId);
  apiRoute(app, "GET /bootstrap", {}, async (req) => {
    const user = signedIn(req);
    const lean = (req.query as { roster?: string }).roster === "lean";
    const [read, harnesses] = await Promise.all([
      snapshot.read().then(async (value) => ({
        ...value,
        bots: await directory.rosterFor(user.id, value.bots, lean),
      })),
      probeHarnesses
        ? probeHarnesses().catch((error: unknown) => {
            req.log.warn({ error: safeError(error) }, "Native harness probes failed");
            return undefined;
          })
        : Promise.resolve(undefined),
    ]);
    const preferences = preferencesFor(user.id);
    const channels = channelsFor(store, user.id, preferences.mainBotId, read.bots);
    const activity =
      lean && (req.query as { activity?: string }).activity === "1" && read.connection.connected
        ? widgetActivity(
            runtime,
            store,
            read.bots,
            await redactAgents(store, collaborators.roster, user.id),
          )
        : undefined;
    return {
      ...(activity && { widgetActivity: activity }),
      user,
      ...(isHouseholdAdmin(config, user.email) ? { canManageHousehold: true } : {}),
      household: store.accounts.users().filter((member) => allowedIdentity(config, member)),
      preferences,
      ...read,
      ...(channels.length ? { channels } : {}),
      csrfToken: req.csrfToken,
      formKey: store.accounts.formKey(user.id),
      ...(config.vapidPublicKey ? { vapidPublicKey: config.vapidPublicKey } : {}),
      nativeApp: config.nativeApp,
      ...(harnesses !== undefined ? { harnesses } : {}),
    };
  });
  apiRoute(app, "POST /connection/retry", {}, async () => {
    snapshot.invalidate();
    const status = await (runtime.reconnect ? runtime.reconnect() : runtime.status());
    snapshot.invalidate();
    return status;
  });
  // A partial save is a merge patch. The parser takes it only on this route, so no other route reads one as whole.
  const json = app.getDefaultJsonParser("error", "error");
  app.addContentTypeParser(MERGE_PATCH, { parseAs: "string" }, (req, body, done) => {
    if (req.method !== "PATCH" || req.routeOptions.url !== "/api/preferences")
      return done(httpError(415, `Only PATCH /api/preferences takes ${MERGE_PATCH}.`), undefined);
    void json(req, body as string, done);
  });
  const partial = (req: { headers: { "content-type"?: string | undefined } }) =>
    mediaType(req.headers["content-type"]) === MERGE_PATCH;
  apiRoute(
    app,
    "PATCH /preferences",
    {
      // A whole body meets the whole schema first, so an older client's refusal lists every field it
      // always did, before the looser partial schema reads the body.
      before: async (req) => {
        if (!partial(req)) preferences.parse(req.body);
      },
      body: preferencesPatch,
    },
    async (req, patch) => {
      const userId = signedIn(req).id;
      const isPartial = partial(req);
      const wholeValue = isPartial ? undefined : preferences.parse(req.body);
      store.personalState.updatePreferences(userId, (previous) =>
        isPartial
          ? patched(previous, compactPatch(patch))
          : whole(previous, compactObject(wholeValue!) as unknown as Preferences),
      );
      return preferencesFor(userId);
    },
  );
  apiRoute(
    app,
    "PUT /preferences/models",
    { body: z.object({ modelFavorites: modelFavoriteList }).strict() },
    async (req, { modelFavorites: rawFavorites }) => {
      const modelFavorites = rawFavorites.map(({ provider, model, harness }) => ({
        provider,
        model,
        ...(harness !== undefined ? { harness } : {}),
      }));
      const userId = signedIn(req).id;
      store.personalState.updatePreferences(userId, (current) => ({
        ...current,
        modelFavorites,
      }));
      return { modelFavorites };
    },
  );
  apiRoute(app, "GET /models", {}, async (req) => {
    const { botId, scope, harness, credentialId, shared, refresh } = z
      .object({
        botId: id.optional(),
        scope: z.enum(["bot", "all"]).optional(),
        harness: z.string().min(1).max(64).optional(),
        credentialId: id.optional(),
        shared: z.enum(["1", "0"]).optional(),
        refresh: z.literal("1").optional(),
      })
      .parse(req.query);
    if (!runtime.modelOptions) throw httpError(409, "This runtime does not expose model options.");
    // An older client asks with botId alone and gets the one-harness catalog it always did,
    // while still scoping personal credential redaction to the signed-in viewer.
    const userId = signedIn(req).id;
    if (
      scope === undefined &&
      harness === undefined &&
      credentialId === undefined &&
      shared === undefined &&
      !refresh
    )
      return runtime.modelOptions(botId, { userId });
    return runtime.modelOptions(botId, {
      ...(scope !== undefined ? { scope } : {}),
      ...(harness !== undefined ? { harness } : {}),
      ...(credentialId !== undefined ? { credentialId } : {}),
      ...(shared !== undefined ? { shared: shared === "1" } : {}),
      refresh: refresh === "1",
      userId,
    });
  });
}

function compactObject(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    out[key] = Array.isArray(entry)
      ? entry.map((item: unknown) =>
          item && typeof item === "object" && !Array.isArray(item)
            ? compactObject(item as Record<string, unknown>)
            : item,
        )
      : entry && typeof entry === "object"
        ? compactObject(entry as Record<string, unknown>)
        : entry;
  }
  return out;
}

const compactPatch = compactObject;
