import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ApiBody } from "../shared/api.js";
import { routineRoomId } from "../shared/collaboration.js";
import { ROUTINE_LIMITS } from "../shared/limits.js";
import type { RequireCapability, Routine, Runtime } from "../shared/types.js";
import { assertScriptRoutineAllowed } from "./admin-gate.js";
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
import { ianaTimezone, id, quietHoursSchema } from "./schemas.js";
import { assertValidRoutineBody } from "./store-native-routines.js";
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
    /** A household administrator, who may let a shared assistant's routine act unattended. */
    canManageHousehold: (req: FastifyRequest) => boolean;
  },
) {
  const { config, runtime, store, roster, requireCapability, canManageHousehold } = collaborators;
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
    name: z.string().min(1).max(ROUTINE_LIMITS.name),
    prompt: z.string().max(ROUTINE_LIMITS.prompt),
    schedule: z.string().min(1).max(ROUTINE_LIMITS.schedule),
    enabled: z.boolean(),
    recipientIds: z.array(id).max(ROUTINE_LIMITS.recipients),
    roomIds: z
      .array(z.string().max(ROUTINE_LIMITS.roomId).regex(routineRoomId))
      .max(ROUTINE_LIMITS.rooms)
      .optional(),
    skills: z
      .array(z.string().trim().min(1).max(ROUTINE_LIMITS.skill))
      .max(ROUTINE_LIMITS.skills)
      .optional(),
    model: z.string().trim().max(ROUTINE_LIMITS.model).nullable().optional(),
    provider: z.string().trim().max(ROUTINE_LIMITS.provider).nullable().optional(),
    script: z.string().trim().max(ROUTINE_LIMITS.script).nullable().optional(),
    noAgent: z.boolean().optional(),
    contextFrom: z
      .array(z.string().trim().min(1).max(ROUTINE_LIMITS.contextFromItem))
      .max(ROUTINE_LIMITS.contextFrom)
      .nullable()
      .optional(),
    timezone: ianaTimezone.nullable().optional(),
    quietHours: quietHoursSchema.nullable().optional(),
    missedPolicy: z.enum(["skip", "run_once"]).nullable().optional(),
    allowUnattendedActions: z.boolean().optional(),
  });
  /**
   * Whether a change to each saved field changes what a routine does or where its results go.
   * Every field is listed, so a new one does not compile until someone decides.
   */
  const changesAllowance: Record<keyof z.infer<typeof routineSchema>, boolean> = {
    // The model reads the name too, with the previous run it is given and in a group chat.
    name: true,
    prompt: true,
    script: true,
    noAgent: true,
    skills: true,
    contextFrom: true,
    model: true,
    provider: true,
    roomIds: true,
    recipientIds: true,
    // A save cannot move a routine to another assistant.
    botId: false,
    // When it runs, not what it does.
    schedule: false,
    timezone: false,
    quietHours: false,
    missedPolicy: false,
    enabled: false,
    allowUnattendedActions: false,
  };
  /** How two saved values compare: a client's empty value and a missing one are the same thing. */
  const value = (field: unknown) =>
    JSON.stringify(Array.isArray(field) && !field.length ? null : field || null);
  /** Both apps pause with a whole save. One that changes nothing else only stops the script. */
  const onlyPauses = (input: ApiBody<"POST /routines">, current: Routine | undefined) =>
    !!current &&
    !input.enabled &&
    (
      [
        "name",
        "prompt",
        "schedule",
        "timezone",
        "quietHours",
        "missedPolicy",
        "script",
        "noAgent",
        "model",
        "provider",
        "skills",
        "contextFrom",
        "allowUnattendedActions",
      ] as const
    ).every((key) => input[key] === undefined || value(input[key]) === value(current[key]));
  /** What a save changes about what the routine does or where its results go. */
  const rewrites = (input: ApiBody<"POST /routines">, current: Routine) => {
    const saved: Record<string, unknown> = {
      ...current,
      // Someone who has left the household is told nothing, so dropping them changes nothing.
      recipientIds: store.routines.getRoutineRecipients(current.botId, current.id).filter((id) => {
        const user = store.accounts.getUser(id);
        return user && allowedIdentity(config, user);
      }),
    };
    const unordered = (field: unknown) =>
      Array.isArray(field) ? field.map(String).sort((a, b) => a.localeCompare(b)) : field;
    return Object.entries(changesAllowance).some(([key, matters]) => {
      const next = input[key as keyof typeof input];
      return (
        matters &&
        next !== undefined &&
        value(unordered(key === "name" ? input.name.trim() : next)) !== value(unordered(saved[key]))
      );
    });
  };
  /**
   * Only the assistant's owner or a household administrator turns unattended actions on. Anyone
   * else who changes what such a routine does, or where it goes, turns it off: what was allowed has
   * changed. So does changing a routine that an allowed one reads from, which this returns true for
   * so the save can end it as it writes.
   */
  const applyAllowanceRule = (
    req: FastifyRequest,
    input: ApiBody<"POST /routines">,
    current: Routine | undefined,
  ) => {
    const assistant = store.presentations.presentation(input.botId);
    const owns = assistant.shared === false && assistant.ownerId === signedIn(req).id;
    if (owns || canManageHousehold(req)) return false;
    const allowed = current?.allowUnattendedActions === true;
    if (input.allowUnattendedActions && !allowed)
      throw httpError(
        403,
        "Only a household administrator can let a shared assistant's routine sign in and make changes.",
      );
    if (!current || !rewrites(input, current)) return false;
    if (allowed) input.allowUnattendedActions = false;
    return true;
  };
  const saveRoutine = async (
    req: FastifyRequest,
    input: ApiBody<"POST /routines">,
    routineId?: string,
  ) => {
    const userId = signedIn(req).id;
    const all =
      routineId || input.contextFrom?.some((ref) => ref !== "self")
        ? await runtime.routines(input.botId)
        : [];
    // Two assistants may hold routines with the same ID; this save is for the named assistant's.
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
    assertValidRoutineBody({
      prompt: effective.prompt,
      scriptCommand: effective.script,
      skills: effective.skills,
      noAgent: effective.noAgent,
    });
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
    // Checked last, so a refused routine never waits on the runtime's room catalog. Saves run one at a time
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
      // An omitted script stays, so what decides is whether the saved routine will run one.
      const needsScriptRight =
        !!(input.script === undefined ? current?.script : input.script)?.trim() &&
        !onlyPauses(input, current);
      if (needsScriptRight) assertScriptRoutineAllowed(config, store, req);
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
      // Last, once the save is known to be allowed and its rooms are settled.
      const revokeReaders = applyAllowanceRule(req, input, current);
      return runtime.saveRoutine(
        input,
        routineId,
        needsScriptRight || revokeReaders
          ? {
              ...(needsScriptRight && { scriptAuthorId: userId }),
              ...(revokeReaders && { revokeReaders }),
            }
          : undefined,
      );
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
    async (req, input) => saveRoutine(req, input),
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
    async (req, input) => saveRoutine(req, input, req.params.id),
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
