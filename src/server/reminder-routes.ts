import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import type { Config } from "./config.js";
import { httpError } from "./http-error.js";
import { householdMembers, wireReminder } from "./reminders.js";
import { id } from "./schemas.js";
import type { Store } from "./store.js";
import type { ReminderRecord } from "./store-reminders.js";

export function installReminderRoutes(
  app: FastifyInstance,
  { config, store }: { config: Config; store: Store },
) {
  const answer = (record: ReminderRecord) => ({ reminder: wireReminder(store, record) });
  apiRoute(app, "GET /reminders", {}, async (req) => {
    const you = signedIn(req).id;
    const members = householdMembers(store, config);
    const names = new Map(members.map((member) => [member.id, member.name]));
    return {
      you,
      members,
      reminders: store.reminders.open(you).map((record) => wireReminder(store, record, names)),
    };
  });
  apiRoute(
    app,
    "POST /reminders",
    {
      body: z.object({ text: z.string(), at: z.string(), recipientId: id.optional() }).strict(),
    },
    async (req, { text, at, recipientId }) => {
      const you = signedIn(req).id;
      const recipient = recipientId ?? you;
      if (!householdMembers(store, config).some((member) => member.id === recipient))
        throw httpError(404, "Household member not found.");
      return answer(store.reminders.create({ recipientId: recipient, creatorId: you, text, at }));
    },
  );
  const params = (req: { params: unknown }) => z.object({ id }).parse(req.params).id;
  apiRoute(
    app,
    "POST /reminders/:id/snooze",
    { body: z.object({ at: z.string() }).strict() },
    async (req, { at }) => answer(store.reminders.snooze(signedIn(req).id, params(req), at)),
  );
  apiRoute(app, "POST /reminders/:id/done", {}, async (req) =>
    answer(store.reminders.done(signedIn(req).id, params(req))),
  );
  apiRoute(app, "POST /reminders/:id/cancel", {}, async (req) =>
    answer(store.reminders.cancel(signedIn(req).id, params(req))),
  );
  apiRoute(app, "POST /reminders/:id/restore", {}, async (req) =>
    answer(store.reminders.restore(signedIn(req).id, params(req))),
  );
}
