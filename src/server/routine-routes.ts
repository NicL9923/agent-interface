import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ApiBody } from "../shared/api.js";
import { routineRoomId } from "../shared/collaboration.js";
import type { ExperienceRequest, ExperienceResult } from "../shared/experience.js";
import { routinePresets } from "../shared/routine-presets.js";
import { ROUTINE_LIMITS } from "../shared/limits.js";
import type { RequireCapability, Routine, Runtime } from "../shared/types.js";
import { assertScriptRoutineAllowed } from "./admin-gate.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import {
  assistantNotFoundError,
  notFound,
  routineById,
  visibleBots,
  visibleTo,
  type Roster,
} from "./bot-access.js";
import {
  assertDeliveryPrivate,
  assertMainOwnChat,
  routineRooms,
  routinesFor,
  serialDelivery,
} from "./collaboration.js";
import { allowedIdentity, type Config } from "./config.js";
import { httpError } from "./http-error.js";
import { ianaTimezone, id, quietHoursSchema, stripUndefined } from "./schemas.js";
import { assertRoutineRevision, assertValidRoutineBody } from "./store-native-routines.js";
import type { Store } from "./store.js";
import { assertNotManaged, managedRoutineKind } from "./main-assistant.js";

export async function assertRoutineEditable(
  runtime: Runtime,
  store: Store,
  routineId: string,
  botId: unknown,
) {
  if (!runtime.experienceRequest) return;
  // Trials belong to one assistant's routine: another assistant's job with the same ID is a different routine.
  for (const trial of store.routines
    .routineTrials(routineId)
    .filter((trial) => trial.botId === botId)) {
    try {
      const response = await runtime.experienceRequest({
        operation: "run_receipt",
        profile: trial.botId,
        routineId,
        requestId: trial.requestId,
        senderId: trial.userId,
      });
      if ("status" in response)
        store.routines.recordRoutineTrialStatus(
          trial.requestId,
          response.status === "uncertain" && response.ownerStatus === "unknown"
            ? "settled"
            : response.status,
        );
      if ("status" in response && response.status === "accepted")
        throw httpError(
          409,
          "This routine is running. Wait for its result before changing or deleting it.",
        );
      if (
        "status" in response &&
        response.status === "uncertain" &&
        "executionId" in response &&
        (!("ownerStatus" in response) || response.ownerStatus !== "unknown")
      )
        throw httpError(
          409,
          "The run is still unconfirmed. Check its status before changing this routine.",
        );
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) {
        store.routines.recordRoutineTrialStatus(trial.requestId, "settled");
        continue;
      }
      throw error;
    }
  }
}

/** Adopts legacy recipients, attaches recipients and managed kinds, and scopes room lists for one person. */
export async function shownRoutines(
  runtime: Runtime,
  store: Store,
  roster: Roster,
  userId: string,
  routines: Routine[],
  filter: (routine: Routine) => boolean = (routine) => visibleTo(store, routine.botId, userId),
) {
  store.routines.adoptLegacyRecipients(routines);
  return routinesFor(
    runtime,
    store,
    roster,
    userId,
    routines.filter(filter).map((row) => {
      const managed = managedRoutineKind(store, row);
      return {
        ...row,
        recipientIds: store.routines.getRoutineRecipients(row.botId, row.id),
        ...(managed ? { managed } : {}),
      };
    }),
  );
}

/** Listing, creating, changing, pausing, stopping, running and deleting routines, plus templates, previews and trials. */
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
    return shownRoutines(runtime, store, roster, signedIn(req).id, await runtime.routines());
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
  const createRoutineSchema = routineSchema.extend({
    requestId: z.uuid().optional(),
  });
  const createPayloadHash = (input: ApiBody<"PUT /routines/:id">) => {
    const sorted = (items: readonly string[] | null | undefined) =>
      items == null ? null : [...new Set(items)].sort((a, b) => a.localeCompare(b));
    return createHash("sha256")
      .update(
        JSON.stringify({
          botId: input.botId,
          name: input.name.trim(),
          prompt: input.noAgent ? "" : input.prompt,
          schedule: input.schedule.trim(),
          enabled: input.enabled,
          recipientIds: sorted(input.recipientIds),
          roomIds: sorted(input.roomIds ?? []),
          skills: sorted(input.skills ?? []),
          model: input.model ?? null,
          provider: input.provider ?? null,
          script: input.script?.trim() || null,
          noAgent: input.noAgent === true,
          contextFrom: sorted(input.contextFrom ?? []),
          timezone: input.timezone ?? null,
          quietHours: input.quietHours ?? null,
          missedPolicy: input.missedPolicy ?? null,
          allowUnattendedActions: input.allowUnattendedActions === true,
        }),
      )
      .digest("hex");
  };
  const replayCreateReceipt = async (
    userId: string,
    requestId: string,
    payloadHash: string,
  ): Promise<Routine | undefined> => {
    const receipt = store.routines.createReceipt(requestId);
    if (!receipt) return undefined;
    if (receipt.creatorId !== userId || receipt.payloadHash !== payloadHash)
      throw httpError(409, "This routine request ID was already used for a different routine.", {
        code: "routine_request_conflict",
      });
    const existing = (await runtime.routines(receipt.botId)).find(
      (row) => row.id === receipt.routineId && row.botId === receipt.botId,
    );
    if (!existing)
      throw httpError(409, "That routine was already created and has since been removed.", {
        code: "routine_request_deleted",
      });
    const [saved] = await routinesFor(runtime, store, roster, userId, [
      {
        ...existing,
        recipientIds: store.routines.getRoutineRecipients(existing.botId, existing.id),
      },
    ]);
    return saved;
  };
  /**
   * Whether a change to each saved field changes what a routine does or where its results go.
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
  /** Older apps pause with a whole save. One that changes nothing else only stops the script. */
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
    rawInput: ApiBody<"POST /routines"> & { revision?: number },
    routineId?: string,
  ) => {
    const userId = signedIn(req).id;
    const { requestId, ...rest } = rawInput;
    const input: Omit<Routine, "id"> & { recipientIds: string[] } = {
      ...rest,
      recipientIds: [...new Set(rest.recipientIds)],
    };
    const createReceipt =
      !routineId && requestId
        ? {
            requestId,
            creatorId: userId,
            payloadHash: createPayloadHash(input),
          }
        : undefined;
    if (createReceipt) {
      const replayed = await replayCreateReceipt(
        userId,
        createReceipt.requestId,
        createReceipt.payloadHash,
      );
      if (replayed) return replayed;
    }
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
    if (previous) {
      assertNotManaged(store, previous);
      assertRoutineRevision(previous.revision, input.revision);
    }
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
      ...(effective.script !== undefined ? { scriptCommand: effective.script } : {}),
      ...(effective.skills !== undefined ? { skills: effective.skills } : {}),
      ...(effective.noAgent !== undefined ? { noAgent: effective.noAgent } : {}),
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
    let committedAtomically = false;
    let replayed: Routine | undefined;
    const routine = await serialDelivery(store, async () => {
      if (createReceipt) {
        replayed = await replayCreateReceipt(
          userId,
          createReceipt.requestId,
          createReceipt.payloadHash,
        );
        if (replayed) return replayed;
      }
      // Read again in this turn: a save or sharing change ahead in the queue may have changed its rooms.
      const current = routineId
        ? (await runtime.routines(input.botId)).find(
            (row) => row.id === routineId && row.botId === input.botId,
          )
        : undefined;
      if (routineId && (!current || current.botId !== input.botId))
        throw httpError(404, "Routine not found");
      if (current) assertRoutineRevision(current.revision, input.revision);
      if (routineId) store.routines.adoptLegacyRecipients(all);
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
      return runtime.saveRoutine(input, routineId, {
        ...(needsScriptRight && { scriptAuthorId: userId }),
        ...(revokeReaders && { revokeReaders }),
        recipientIds: input.recipientIds,
        ...(createReceipt && { createReceipt }),
        onAtomicCommit: () => {
          committedAtomically = true;
        },
      });
    });
    if (replayed) return replayed;
    if (!committedAtomically) {
      store.routines.routineRecipients(input.botId, routine.id, input.recipientIds);
      if (createReceipt) {
        store.routines.recordCreateReceipt({
          requestId: createReceipt.requestId,
          creatorId: createReceipt.creatorId,
          botId: input.botId,
          routineId: routine.id,
          payloadHash: createReceipt.payloadHash,
          createdAt: Date.now(),
        });
      }
    }
    const [saved] = await routinesFor(runtime, store, roster, userId, [
      { ...effective, ...routine, recipientIds: input.recipientIds },
    ]);
    return saved ?? routine;
  };
  apiRoute(
    app,
    "POST /routines",
    {
      body: createRoutineSchema,
      before: async (req) => requireCapability("routines", namedBot(req.body)),
    },
    async (req, input) => saveRoutine(req, stripUndefined(input)),
  );
  // A save names its assistant, so a trial of another assistant's routine with the same ID never blocks it.
  apiRoute(
    app,
    "PUT /routines/:id",
    {
      body: routineSchema.extend({ revision: z.number().int().positive().optional() }),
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
    async (req, input) => saveRoutine(req, stripUndefined(input), req.params.id),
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
  async function visibleBot(userId: string, botId: string) {
    if (!(await visibleBots(runtime, store, userId)).some((row) => row.id === botId))
      throw httpError(404, notFound.error, { code: notFound.code });
  }
  apiRoute(
    app,
    "PATCH /routines/:id/state",
    { body: z.object({ enabled: z.boolean() }).strict() },
    async (req, { enabled }) => {
      const routineId = z.object({ id }).parse(req.params).id;
      const row = routineById(await runtime.routines(), routineId, store, signedIn(req).id);
      if (!row) throw httpError(404, "Routine not found");
      // Check-ins run while they are on; their switch, not pausing, turns them off.
      assertNotManaged(store, row);
      await visibleBot(signedIn(req).id, row.botId);
      await assertRoutineEditable(runtime, store, routineId, row.botId);
      if (!runtime.setRoutineEnabled)
        throw httpError(409, "This integration cannot change routine state independently.");
      await serialDelivery(store, async () => {
        if (enabled) {
          const current = (await runtime.routines(row.botId)).find(
            (other) => other.id === routineId && other.botId === row.botId,
          );
          if (!current) throw httpError(404, "Routine not found");
          if (current.script?.trim()) assertScriptRoutineAllowed(config, store, req);
          await assertDeliveryPrivate(runtime, store, current.botId, current.roomIds ?? []);
        }
        await runtime.setRoutineEnabled!(row.botId, routineId, enabled);
      });
      return { ok: true };
    },
  );
  // Stopping a run is like pausing: it never sends anything anywhere, so no delivery check applies.
  // It is allowed during a trial, which is exactly a run someone may want to stop; the trial then ends.
  apiRoute(app, "POST /routines/:id/stop", {}, async (req) => {
    const routineId = z.object({ id }).parse(req.params).id;
    const row = routineById(await runtime.routines(), routineId, store, signedIn(req).id);
    if (!row) throw httpError(404, "Routine not found");
    await visibleBot(signedIn(req).id, row.botId);
    if (!runtime.stopRoutineRun)
      throw httpError(409, "This integration cannot stop a routine run.");
    return { stopped: await runtime.stopRoutineRun(row.botId, routineId) };
  });
  const experienceRequest = async <R extends ExperienceRequest>(
    input: R,
  ): Promise<ExperienceResult<R["operation"]>> => {
    if (!(await runtime.listBots()).some((row) => row.id === input.profile))
      throw assistantNotFoundError();
    if (!runtime.experienceRequest)
      throw httpError(409, "Memory and routine preview support are unavailable on this runtime.");
    return runtime.experienceRequest(input);
  };
  apiRoute(app, "GET /routines/templates", {}, async () => routinePresets);
  apiRoute(
    app,
    "POST /routines/preview",
    {
      body: z
        .object({
          botId: id,
          schedule: z.string().trim().min(1).max(500),
          timezone: ianaTimezone.optional(),
        })
        .strict(),
    },
    async (_req, body) => {
      return experienceRequest({
        operation: "preview",
        profile: body.botId,
        schedule: body.schedule,
        ...(body.timezone !== undefined ? { timezone: body.timezone } : {}),
      });
    },
  );
  const routine = async (routineId: string, userId: string) => {
    const row = routineById(await runtime.routines(), routineId, store, userId);
    if (!row) throw httpError(404, "Routine not found");
    return row;
  };
  apiRoute(
    app,
    "POST /routines/:id/run",
    { body: z.object({ requestId: z.uuid() }).strict() },
    async (req, { requestId }) => {
      const params = z.object({ id }).parse(req.params);
      const userId = signedIn(req).id;
      const previous = store.routines.routineTrial(requestId);
      if (previous && (previous.userId !== userId || previous.routineId !== params.id))
        throw httpError(409, "This run request ID belongs to a different routine or person");
      const row = previous
        ? { botId: previous.botId, id: previous.routineId }
        : await routine(params.id, userId);
      // A trial delivers like a scheduled run, so its rooms are checked as the runtime has them now, in turn with
      // sharing changes and routine saves.
      const receipt = await serialDelivery(store, async () => {
        // The same assistant's routine the runtime runs, read again in this turn.
        const current = (await runtime.routines(row.botId)).find(
          (other) => other.id === row.id && other.botId === row.botId,
        );
        // A retried trial whose routine the runtime no longer has, such as a one-shot routine that removed itself,
        // cannot run again and only reads its receipt. Any other routine the app cannot find is refused.
        if (current || !previous)
          await assertDeliveryPrivate(
            runtime,
            store,
            row.botId,
            current ? (current.roomIds ?? []) : undefined,
          );
        store.routines.rememberRoutineTrial(requestId, userId, row.id, row.botId);
        // A competing request may have reserved this ID while we were checking rooms.
        const owner = store.routines.routineTrial(requestId)!;
        if (owner.userId !== userId || owner.botId !== row.botId || owner.routineId !== row.id)
          throw httpError(409, "This run request ID belongs to a different routine or person");
        return experienceRequest({
          operation: "run",
          profile: row.botId,
          routineId: row.id,
          requestId,
          senderId: userId,
        });
      });
      if ("status" in receipt) store.routines.recordRoutineTrialStatus(requestId, receipt.status);
      return receipt;
    },
  );
  apiRoute(app, "GET /routines/:id/runs/:requestId", {}, async (req) => {
    const params = z.object({ id, requestId: z.uuid() }).parse(req.params);
    const userId = signedIn(req).id;
    const row = store.routines.routineTrial(params.requestId);
    if (!row || row.userId !== userId || row.routineId !== params.id)
      throw httpError(404, "Run receipt not found");
    const receipt = await experienceRequest({
      operation: "run_receipt",
      profile: row.botId,
      routineId: row.routineId,
      requestId: params.requestId,
      senderId: userId,
    });
    if ("status" in receipt)
      store.routines.recordRoutineTrialStatus(
        params.requestId,
        receipt.status === "uncertain" && receipt.ownerStatus === "unknown"
          ? "settled"
          : receipt.status,
      );
    return receipt;
  });
}
