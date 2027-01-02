import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  assistantNameMessage,
  IncompleteCreationError,
  InvalidInput,
  NotFound,
} from "../shared/errors.js";
import {
  botIdFor,
  reasoningLevels,
  serviceTiers,
  type Avatar,
  type Bot,
  type BotInput,
  type RequireCapability,
  type Runtime,
} from "../shared/types.js";
import { unreadSince } from "../shared/unread.js";
import { asksForNativeHarness } from "../shared/harness.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { assistantNotFoundError, visible, type Roster } from "./bot-access.js";
import { assertRoutinesStayPrivate, serialDelivery } from "./collaboration.js";
import { assertCredentialSelectableBy } from "./credential-policy.js";
import type { SharedSignInAdmin } from "./shared-sign-in.js";
import { httpError } from "./http-error.js";
import { avatar, botSaveRequest, id, stripUndefined } from "./schemas.js";
import { ALL_TALK_VOICES } from "../shared/voice.js";
import type { Store } from "./store.js";
import { readRoster } from "./runtime-snapshot.js";
import type { RosterPresentation } from "./store-presentation.js";
import { assertMainShareConfirmed, clearMainAssistantAfterSharing } from "./main-assistant.js";

/** Marks a row unread when its latest message is newer than this person's last read of the chat. */
function withUnread(bot: Bot, readAt: number | undefined): Bot {
  return unreadSince(bot.lastMessage?.at, readAt) ? { ...bot, unread: true } : bot;
}

/** Roster rows as each person sees them, shared by the bot routes, bootstrap and the roster stream. */
export class BotDirectory {
  // Retain writable configuration across failed detail reads, like the runtime's roster fallback.
  private readonly details = new Map<string, Bot>();
  constructor(
    private readonly runtime: Runtime,
    private readonly store: Store,
    readonly administersSharedSignIn?: SharedSignInAdmin,
  ) {}
  remember(bot: Bot) {
    this.details.set(bot.id, bot);
    return bot;
  }
  forget(botId: string) {
    this.details.delete(botId);
  }
  /** Omit another member's personal provider account id/label when returning bot details. */
  private redactCredential(bot: Bot, viewerId?: string): Bot {
    const hide = (id: string) => {
      const stored = this.store.managedBots.getCredential(id);
      return (
        stored?.ownerId &&
        stored.ownerId !== viewerId &&
        !this.administersSharedSignIn?.(stored, viewerId)
      );
    };
    const result = { ...bot };
    if (bot.credential && hide(bot.credential.id)) delete result.credential;
    if (bot.fallbacks?.some((target) => hide(target.credentialId))) delete result.fallbacks;
    return result;
  }
  /** Applies household sharing, avatar, and Talk voice presentation stored in WildBots. */
  decorate(
    bot: Bot,
    viewerId?: string,
    presentation: RosterPresentation = this.store.presentations
      .rosterPresentations([bot.id])
      .get(bot.id) ?? {},
  ): Bot {
    const voice = presentation.voice ?? bot.voice;
    const { voice: _, ...rest } = this.redactCredential(bot, viewerId);
    return {
      ...rest,
      ...presentation,
      ...(presentation.avatar === undefined && bot.avatar !== undefined
        ? { avatar: bot.avatar }
        : {}),
      ...(voice ? { voice } : {}),
    };
  }
  private lean({
    instructions,
    enabledMcpServers,
    availableMcpServers,
    enabledTools,
    enabledSkills,
    credential,
    fallbacks,
    fallbackCount,
    fallbackDefault,
    ...bot
  }: Bot): Bot {
    return bot;
  }
  visibleRoster(
    userId: string,
    bots: Bot[],
    lean: boolean,
    presentations = this.store.presentations.rosterPresentations(bots.map((bot) => bot.id)),
  ) {
    return bots
      .map((bot) => this.decorate(lean ? this.lean(bot) : bot, userId, presentations.get(bot.id)))
      .filter((bot) => visible(bot, userId));
  }
  /** The roster this person may see, lean or with each assistant's writable configuration. */
  async rosterFor(userId: string, bots: Bot[], lean: boolean) {
    const ids = new Set(bots.map((bot) => bot.id));
    for (const id of this.details.keys()) if (!ids.has(id)) this.details.delete(id);
    const reads = this.store.notifications.chatReads(userId);
    const presentations = this.store.presentations.rosterPresentations([...ids]);
    const rows = this.visibleRoster(userId, bots, lean, presentations).map((bot) =>
      withUnread(bot, reads.get(bot.id)),
    );
    const readDetail = this.runtime.botDetail?.bind(this.runtime);
    if (lean || !readDetail) return rows;
    // Build 5 and cached bundles initialize writable settings from these rows.
    // Missing configuration is unsafe for those clients, so full remains the default.
    const detailed = await Promise.all(
      rows.map(async (bot) => {
        try {
          const value = this.remember(await readDetail(bot.id));
          const detail = this.decorate(value, userId, presentations.get(value.id));
          // The runtime's detail does not name itself; the roster row does.
          const { harness, capabilities } = bot;
          return withUnread(
            {
              ...detail,
              ...(harness ? { harness } : {}),
              ...(capabilities ? { capabilities } : {}),
            },
            reads.get(bot.id),
          );
        } catch (error) {
          if (error instanceof NotFound && error.code === "assistant_not_found") {
            this.details.delete(bot.id);
            return undefined;
          }
          // Undefined configuration keys in lean rows must not erase saved settings.
          const cached = this.details.get(bot.id);
          return {
            ...(cached ? this.redactCredential(cached, userId) : undefined),
            ...this.lean(bot),
          };
        }
      }),
    );
    return detailed.filter((bot): bot is Bot => bot !== undefined);
  }
}

/**
 * A native harness records its personal assistant's owner itself, so it is told who that is.
 */
function withOwner(input: BotInput, ownerId: string | undefined): BotInput & { ownerId?: string } {
  return ownerId && asksForNativeHarness(input.harness) ? { ...input, ownerId } : input;
}

export interface CreateBotWithPresentationOptions {
  id: string;
  userId: string;
  input: BotInput & { ownerId?: string };
  presentation: { shared: boolean; ownerId?: string; avatar?: Avatar };
}

/**
 * Checks name uniqueness and routine privacy, records sharing before the runtime creates the
 * profile, handles incomplete creation and rollback, and refreshes roster and directory caches.
 */
export async function createBotWithPresentation(
  collaborators: {
    runtime: Runtime;
    store: Store;
    roster: Roster;
    directory?: BotDirectory;
  },
  options: CreateBotWithPresentationOptions,
): Promise<Bot> {
  const { runtime, store, roster, directory } = collaborators;
  const { id, userId, input, presentation } = options;
  // A room may still list an earlier assistant with this ID, which the new one would open again.
  // Checked and created in one turn with the other changes that decide who reads routine posts.
  const bot = await serialDelivery(store, async () => {
    if (await roster.has(id))
      throw httpError(409, "An assistant with this name already exists. Choose another name.");
    await assertRoutinesStayPrivate(runtime, store, userId, id, presentation);
    const prior = store.presentations.presentation(id);
    const version = store.presentations.swapPresentation(id, prior, presentation);
    let saved: Bot;
    try {
      saved = await runtime.saveBot(withOwner(input, presentation.ownerId));
    } catch (error) {
      // If the runtime created the profile and then failed to remove it, it stays the creator's.
      if (error instanceof IncompleteCreationError) {
        const created = error.createdBotId;
        if (created !== id) {
          if (version !== false) store.presentations.restorePresentation(id, version, prior);
          store.presentations.savePresentation(created, presentation);
        } else if (presentation.avatar) {
          store.presentations.savePresentation(created, presentation);
        }
        roster.forget();
        throw httpError(
          502,
          `WildBots created ${input.name} but could not finish setting it up. It exists${input.shared ? "" : " and stays your personal assistant"}; review it in its settings.`,
          { expose: true, code: "created_incomplete" },
        );
      }
      if (version !== false) store.presentations.restorePresentation(id, version, prior);
      throw error;
    }
    // A runtime that names it differently still gets its record; avatar is stored after swapPresentation.
    if (saved.id !== id) {
      if (version !== false) store.presentations.restorePresentation(id, version, prior);
      store.presentations.savePresentation(saved.id, presentation);
    } else if (presentation.avatar) {
      store.presentations.savePresentation(saved.id, presentation);
    }
    roster.forget();
    return saved;
  });
  return directory ? directory.decorate(directory.remember(bot), userId) : bot;
}

/** Creating, reading, changing and deleting assistants, with their avatar, inference and skills. */
export function installBotRoutes(
  app: FastifyInstance,
  collaborators: {
    runtime: Runtime;
    store: Store;
    roster: Roster;
    directory: BotDirectory;
    requireCapability: RequireCapability;
    canManageHousehold?: (req: FastifyRequest) => boolean;
  },
) {
  const { runtime, store, roster, directory, requireCapability, canManageHousehold } =
    collaborators;
  const listed = async (botId: string) => {
    const bots = await runtime.listBots();
    const bot = bots.find((row) => row.id === botId);
    if (bot) return bot;
    throw assistantNotFoundError();
  };
  apiRoute(app, "GET /bots/:id/inference", {}, async (req) => {
    if (!runtime.inferenceSettings) throw httpError(409, "Inference controls are unavailable.");
    return runtime.inferenceSettings(req.params.id);
  });
  const inference = z
    .object({
      reasoning: z.enum(reasoningLevels).optional(),
      speed: z.enum(serviceTiers).optional(),
    })
    .strict()
    .refine((value) => Object.keys(value).length > 0);
  const configurable = {
    before: (req: { params: { id: string } }) =>
      requireCapability("botConfiguration", req.params.id),
  };
  apiRoute(
    app,
    "PATCH /bots/:id/inference",
    { ...configurable, body: inference },
    async (req, update) => {
      if (!runtime.inferenceSettings) throw httpError(409, "Inference controls are unavailable.");
      return runtime.inferenceSettings(req.params.id, stripUndefined(update));
    },
  );
  apiRoute(app, "GET /bots", {}, async (req) => {
    const bots = await readRoster(runtime);
    return directory.rosterFor(
      signedIn(req).id,
      bots,
      (req.query as { roster?: string }).roster === "lean",
    );
  });
  function checkAccounts(input: BotInput, userId: string) {
    const ids = new Set(input.fallbacks?.map((target) => target.credentialId));
    if (input.credentialId !== undefined) ids.add(input.credentialId);
    for (const id of ids)
      assertCredentialSelectableBy(store, id, userId, directory.administersSharedSignIn);
  }
  // A new assistant is created on the runtime its harness names, or the default runtime.
  apiRoute(
    app,
    "POST /bots",
    {
      // The default runtime configures its own new assistants. One on a native harness is validated
      // by the harness runtime itself.
      before: async (req) => {
        if (!asksForNativeHarness((req.body as { harness?: unknown } | undefined)?.harness))
          await requireCapability("botConfiguration", undefined);
      },
      body: botSaveRequest,
    },
    async (req, body) => {
      const { confirmPrivate: _, confirmMainCleared: __, ...rawInput } = body;
      const input = stripUndefined(rawInput);
      const userId = signedIn(req).id;
      checkAccounts(input, userId);
      const next: { shared: boolean; ownerId?: string } = input.shared
        ? { shared: true }
        : { shared: false, ownerId: userId };
      // Its sharing is recorded before the runtime creates it, so a personal one is never briefly
      // public and a recreated ID never inherits an old record. An existing assistant's is never touched.
      const id = botIdFor(input.name);
      // A name of only emoji or punctuation makes no ID, so the runtime would get no valid assistant ID.
      if (!id) throw new InvalidInput(assistantNameMessage, "assistant_name_invalid");
      return createBotWithPresentation(
        { runtime, store, roster, directory },
        { id, userId, input, presentation: next },
      );
    },
  );
  apiRoute(app, "GET /bots/:id", {}, async (req) => {
    const botId = req.params.id;
    const value = runtime.botDetail
      ? await runtime.botDetail(botId)
      : (await runtime.listBots()).find((bot) => bot.id === botId);
    if (!value) throw assistantNotFoundError();
    return directory.decorate(directory.remember(value), signedIn(req).id);
  });
  apiRoute(app, "PATCH /bots/:id", { ...configurable, body: botSaveRequest }, async (req, body) => {
    const { confirmPrivate, confirmMainCleared, ...rawInput } = body;
    const input = stripUndefined(rawInput);
    // Only its owner reaches a private assistant, so a personal one always belongs to the
    // person saving it. Claiming one everyone could see hides it from them, so it needs a yes.
    const id = req.params.id,
      userId = signedIn(req).id;
    checkAccounts(input, userId);
    const previous = store.presentations.presentation(id);
    // Another member may have made it theirs since this request was let in.
    if (!visible(previous, userId)) throw assistantNotFoundError();
    if (input.fallbacks !== undefined) {
      for (const target of store.managedBots.getManagedBot(id)?.fallbacks ?? [])
        assertCredentialSelectableBy(
          store,
          target.credentialId,
          userId,
          directory.administersSharedSignIn,
        );
    }
    if (!input.shared && !(previous.shared === false && previous.ownerId) && !confirmPrivate)
      throw httpError(
        409,
        "Confirm making this assistant personal. It will disappear for the rest of the household.",
        { code: "private_confirmation_required" },
      );
    // Only its owner can share a personal assistant, so only their main assistant can end this way.
    const sharingOwnedPrivate =
      input.shared && previous.shared === false && previous.ownerId === userId;
    // Claim the new sharing before changing anything, and only if nobody changed it first.
    const next: { shared: boolean; ownerId?: string } = input.shared
      ? { shared: true }
      : { shared: false, ownerId: userId };
    let bot;
    try {
      bot = await serialDelivery(store, async () => {
        if (sharingOwnedPrivate) assertMainShareConfirmed(store, userId, id, confirmMainCleared);
        await assertRoutinesStayPrivate(runtime, store, userId, id, next);
        const version = store.presentations.swapPresentation(id, previous, next);
        if (version === false)
          throw httpError(
            409,
            "Someone changed who can see this assistant while you were saving. Review it and try again.",
            { code: "sharing_changed" },
          );
        // A failed save puts sharing back only if no later save has changed it since.
        let saved;
        try {
          saved = await runtime.saveBot(withOwner(input, next.ownerId), id);
        } catch (error) {
          store.presentations.restorePresentation(id, version, previous);
          throw error;
        }
        if (sharingOwnedPrivate) await clearMainAssistantAfterSharing(store, runtime, userId, id);
        return saved;
      });
    } finally {
      roster.forget();
    }
    return directory.decorate(directory.remember(bot), userId);
  });
  apiRoute(app, "DELETE /bots/:id", {}, async (req) => {
    const id = req.params.id;
    const pending = req.pendingDeletionGeneration !== undefined;
    if (pending) {
      if (!canManageHousehold?.(req)) throw assistantNotFoundError();
      await requireCapability("botConfiguration", undefined);
    } else {
      await requireCapability("botConfiguration", id);
    }
    // Deleting only closes the rooms that list this assistant, so it needs no routine check, but it waits
    // its turn: a creation reusing the ID then checks the rooms after this record is gone.
    await serialDelivery(store, async () => {
      // A queued delete must never delete a replacement that reused the same name.
      if (
        store.managedBots.pendingDeletionGeneration(id) !== req.pendingDeletionGeneration ||
        (!pending && runtime.botLifetime?.(id) !== req.deletionTarget)
      )
        throw assistantNotFoundError();
      const hadManagedBot = Boolean(store.managedBots.getManagedBot(id));
      try {
        await runtime.deleteBot(id);
      } catch (error) {
        if (
          store.managedBots.hasPendingDeletion(id) ||
          (hadManagedBot && !store.managedBots.getManagedBot(id))
        ) {
          directory.forget(id);
          roster.forget();
        }
        throw error;
      }
      directory.forget(id);
      // Non-native runtimes do not run deleteBotAtomically, so clear app state for reused IDs.
      if (!pending && !(hadManagedBot && !store.managedBots.getManagedBot(id))) {
        store.forgetBot(id);
      }
    });
    roster.forget();
    return { ok: true };
  });
  apiRoute(app, "PUT /bots/:id/avatar", { body: avatar }, async (req, rawValue) => {
    const value: Avatar = stripUndefined(rawValue);
    const bot = await listed(req.params.id);
    store.presentations.saveAvatar(bot.id, value, bot.shared);
    return value;
  });
  // Like the avatar, anyone who sees the assistant may change how it sounds.
  apiRoute(
    app,
    "PUT /bots/:id/voice",
    { body: z.object({ voice: z.enum(ALL_TALK_VOICES) }).strict() },
    async (req, { voice }) => {
      const bot = await listed(req.params.id);
      store.presentations.saveVoice(bot.id, voice);
      return { voice };
    },
  );
  const catalogIds = z.object({ ids: z.array(id).max(500) });
  apiRoute(app, "GET /bots/:id/skills", {}, async (req) => {
    await requireCapability("skills", req.params.id);
    return runtime.skills(req.params.id);
  });
  apiRoute(
    app,
    "PUT /bots/:id/skills",
    { before: (req) => requireCapability("skills", req.params.id), body: catalogIds },
    async (req, { ids }) => {
      await runtime.setSkills(req.params.id, ids);
      return { ok: true };
    },
  );
}
