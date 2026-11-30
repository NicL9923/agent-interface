import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ApiBody } from "../shared/api.js";
import { routineRoomId } from "../shared/collaboration.js";
import type { RequireCapability, Runtime } from "../shared/types.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { routineById, visibleTo, type Roster } from "./bot-access.js";
import {
  assertDeliveryPrivate,
  assertMainOwnChat,
  routineRooms,
  routinesFor,
  serialDelivery,
} from "./collaboration.js";
import { allowedIdentity, type Config } from "./config.js";
import { assertRoutineEditable } from "./experience.js";
import { httpError } from "./http-error.js";
import { id } from "./schemas.js";
import type { Store } from "./store.js";
import { assertNotManaged, managedRoutineKind } from "./main-assistant.js";

/** Listing, creating, changing and deleting routines. Running, pausing and trials live in experience.ts. */
export function installRoutineRoutes(
  app: FastifyInstance,
  collaborators: {
    config: Config;
    runtime: Runtime;
    store: Store;
    roster: Roster;
    requireCapability: RequireCapability;
  },
) {
  const { config, runtime, store, roster, requireCapability } = collaborators;
  // A save names its assistant before its body is parsed: a malformed one goes to the default runtime, then fails validation.
  const namedBot = (body: unknown) => {
    const botId = (body as { botId?: unknown } | undefined)?.botId;
    return typeof botId === "string" ? botId : undefined;
  };
  // Every assistant's routines, so the default runtime decides whether there is a list at all.
  apiRoute(app, "GET /routines", {}, async (req) => {
    await requireCapability("routines", undefined);
    const userId = signedIn(req).id;
    const all = await runtime.routines();
    store.routines.adoptLegacyRecipients(all);
    return routinesFor(
      runtime,
      store,
      roster,
      userId,
      all
        .filter((r) => visibleTo(store, r.botId, userId))
        .map((r) => {
          const managed = managedRoutineKind(store, r);
          return {
            ...r,
            recipientIds: store.routines.getRoutineRecipients(r.botId, r.id),
            ...(managed ? { managed } : {}),
          };
        }),
    );
  });
  const routineSchema = z.object({
    botId: id,
    name: z.string().min(1).max(100),
    prompt: z.string().max(50000),
    schedule: z.string().min(1).max(500),
    enabled: z.boolean(),
    recipientIds: z.array(id).max(20),
    roomIds: z.array(z.string().max(200).regex(routineRoomId)).max(10).optional(),
    skills: z.array(z.string().trim().min(1).max(500)).max(100).optional(),
    model: z.string().trim().max(500).nullable().optional(),
    provider: z.string().trim().max(200).nullable().optional(),
    enabledToolsets: z.array(z.string().trim().min(1).max(200)).max(100).nullable().optional(),
    script: z.string().trim().max(2000).nullable().optional(),
    noAgent: z.boolean().optional(),
    contextFrom: z.array(z.string().trim().min(1).max(200)).max(100).nullable().optional(),
    timezone: z.string().trim().min(1).max(100).nullable().optional(),
    quietHours: z
      .object({
        start: z.string().regex(/^\d{2}:\d{2}$/),
        end: z.string().regex(/^\d{2}:\d{2}$/),
      })
      .nullable()
      .optional(),
    missedPolicy: z.enum(["skip", "run_once"]).nullable().optional(),
  });
  const saveRoutine = async (
    userId: string,
    input: ApiBody<"POST /routines">,
    routineId?: string,
  ) => {
    const all =
      routineId || input.contextFrom?.some((ref) => ref !== "self")
        ? await runtime.routines(input.botId)
        : [];
    // Hermes lets two assistants hold jobs with one ID; this save is for the named assistant's.
    const previous = routineId
      ? all.find((row) => row.id === routineId && row.botId === input.botId)
      : undefined;
    if (routineId && (!previous || previous.botId !== input.botId))
      throw httpError(404, "Routine not found");
    if (previous) assertNotManaged(store, previous);
    // Compare against native state before forwarding updates. This also preserves
    // uneditable settings and avoids revalidating an untouched, missing script/source.
    for (const key of [
      "skills",
      "model",
      "provider",
      "enabledToolsets",
      "script",
      "noAgent",
      "contextFrom",
    ] as const) {
      if (
        previous &&
        input[key] !== undefined &&
        JSON.stringify(input[key]) === JSON.stringify(previous[key])
      )
        delete input[key];
    }
    const effective = { ...previous, ...input };
    if (effective.noAgent && !effective.script?.trim())
      throw httpError(
        400,
        "Script-only routines require a script from this assistant's scripts directory.",
      );
    if (!effective.prompt.trim() && !effective.script?.trim() && !effective.skills?.length)
      throw httpError(
        400,
        "Add instructions, a skill, or a profile script for this routine to run.",
      );
    if (
      input.contextFrom?.some(
        (ref) => ref !== "self" && !all.some((row) => row.id === ref && row.botId === input.botId),
      )
    )
      throw httpError(400, "Context sources must be existing routines for this assistant.");
    if (
      (input.model !== undefined || input.provider !== undefined) &&
      (effective.model || effective.provider)
    ) {
      if (!runtime.modelOptions)
        throw httpError(
          409,
          "Model choices are unavailable. Keep the existing model or try again after reconnecting.",
        );
      const catalog = await runtime.modelOptions(input.botId);
      const provider = catalog.providers.find(
        (row) => row.id === effective.provider || row.aliases?.includes(effective.provider ?? ""),
      );
      if (
        !provider ||
        !provider.authenticated ||
        (effective.model &&
          !provider.models.some((row) => row.id === effective.model && row.available))
      )
        throw httpError(
          400,
          "Choose a model from an existing connected provider, or use the assistant's model.",
        );
    }
    if (
      input.recipientIds.some((id) => {
        const user = store.accounts.getUser(id);
        return !user || !allowedIdentity(config, user);
      })
    )
      throw httpError(400, "Routine recipients must be signed-in household members");
    // Nobody else would ever receive a private assistant's results, so do not pretend they will.
    const owner = store.presentations.presentation(input.botId);
    if (
      owner.shared === false &&
      owner.ownerId &&
      input.recipientIds.some((id) => id !== owner.ownerId)
    )
      throw httpError(400, "Only you can receive your personal assistant's routine results.", {
        code: "private_recipients",
      });
    // Checked last, so a refused routine never waits on Hermes's room catalog. Saves run one at a time
    // with sharing changes, which recheck routine rooms.
    const routine = await serialDelivery(store, async () => {
      // Read again in this turn: a save or sharing change ahead in the queue may have changed its rooms.
      const current = routineId
        ? (await runtime.routines(input.botId)).find(
            (row) => row.id === routineId && row.botId === input.botId,
          )
        : undefined;
      if (routineId && (!current || current.botId !== input.botId))
        throw httpError(404, "Routine not found");
      if (input.roomIds !== undefined) {
        const rooms = await routineRooms(runtime, store, userId, input, current?.roomIds);
        if (rooms === undefined) delete input.roomIds;
        else input.roomIds = rooms;
      }
      const nextRooms = input.roomIds ?? current?.roomIds ?? [];
      // A main assistant's routine posts only in its own chat, paused or not.
      assertMainOwnChat(store, input.botId, nextRooms);
      // An enabled routine delivers, so every room it will post in is checked.
      if (input.enabled) {
        await assertDeliveryPrivate(runtime, store, input.botId, nextRooms);
      }
      return runtime.saveRoutine(input, routineId);
    });
    if (routineId) store.routines.adoptLegacyRecipients(all);
    store.routines.routineRecipients(input.botId, routine.id, input.recipientIds);
    const [saved] = await routinesFor(runtime, store, roster, userId, [
      { ...effective, ...routine, recipientIds: input.recipientIds },
    ]);
    return saved;
  };
  apiRoute(
    app,
    "POST /routines",
    {
      body: routineSchema,
      before: async (req) => requireCapability("routines", namedBot(req.body)),
    },
    async (req, input) => saveRoutine(signedIn(req).id, input),
  );
  // A save names its assistant, so a trial of another assistant's routine with the same ID never blocks it.
  apiRoute(
    app,
    "PUT /routines/:id",
    {
      body: routineSchema,
      before: async (req) => {
        await requireCapability("routines", namedBot(req.body));
        await assertRoutineEditable(
          runtime,
          store,
          req.params.id,
          (req.body as { botId?: unknown } | undefined)?.botId,
        );
      },
    },
    async (req, input) => saveRoutine(signedIn(req).id, input, req.params.id),
  );
  apiRoute(app, "DELETE /routines/:id", {}, async (req) => {
    // The ID names its assistant only once the routines are read, so the default runtime answers first.
    await requireCapability("routines", undefined);
    const userId = signedIn(req).id;
    await serialDelivery(store, async () => {
      const routine = routineById(await runtime.routines(), req.params.id, store, userId);
      if (!routine) throw httpError(404, "Routine not found");
      await requireCapability("routines", routine.botId);
      assertNotManaged(store, routine);
      await assertRoutineEditable(runtime, store, routine.id, routine.botId);
      await runtime.deleteRoutine(routine.id, routine.botId);
      store.routines.routineRecipients(routine.botId, routine.id, []);
    });
    return { ok: true };
  });
}
