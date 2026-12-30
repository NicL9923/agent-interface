import { expect, it, vi } from "vitest";
import { redactAgents, Roster } from "../../src/server/bot-access.js";
import { shownMessages } from "../../src/server/conversation-view.js";
import { Store } from "../../src/server/store.js";
import type { Message } from "../../src/shared/types.js";

it("attributes a whole window by indexed message then request ID before redacting private content", async () => {
  const store = new Store(":memory:");
  try {
    const one = { id: "one", name: "One" };
    const two = { id: "two", name: "Two" };
    for (const user of [one, two])
      store.accounts.user({ ...user, email: user.id + "@example.test" });
    store.presentations.savePresentation("secret", { shared: false, ownerId: two.id });
    const roster = new Roster({ listBots: async () => [] }, store);
    const redact = await redactAgents(store, roster, one.id);
    const record = (botId: string, requestId: string, senderId: string, messageId: string) => {
      store.submissions.intent({ botId, requestId, senderId, text: "same", attachments: [] });
      store.submissions.receipt({ requestId, status: "accepted", messageId });
    };
    record("other", "other-request", two.id, "canonical");
    record("shared", "canonical", two.id, "another");
    record("shared", "first", one.id, "canonical");
    record("shared", "later", two.id, "canonical");
    record("shared", "fallback", two.id, "different");
    const canonical: Message = {
      id: "canonical",
      role: "user",
      text: "hello",
      origin: { kind: "agent", visibility: "activity", handle: "secret" },
    };
    const untouched: Message = { id: "unknown", role: "assistant", text: "ok" };
    const messages: Message[] = [
      untouched,
      canonical,
      { id: "fallback", role: "assistant", text: "retry" },
      { ...canonical, id: "hidden" },
      { ...canonical, role: "tool", text: "secret" },
    ];
    const prepare = vi.spyOn(store.db, "prepare");
    expect(shownMessages(store, "shared", redact, [])).toEqual([]);
    expect(prepare).not.toHaveBeenCalled();
    const shown = shownMessages(store, "shared", redact, messages);
    expect(shown[0]).toBe(untouched);
    expect(shown).toEqual([
      untouched,
      { ...canonical, origin: undefined, sender: one },
      { ...messages[2], origin: undefined, sender: two },
      expect.objectContaining({
        text: expect.stringContaining("private"),
        origin: { kind: "agent", visibility: "activity" },
      }),
      { ...messages[4], origin: undefined, sender: one, text: "" },
    ]);
    expect(canonical.origin?.handle).toBe("secret");
    expect(prepare).toHaveBeenCalledOnce();
    const sql = prepare.mock.calls[0]![0];
    prepare.mockRestore();
    const plan = store.db
      .prepare("EXPLAIN QUERY PLAN " + sql)
      .all("[]", "shared")
      .map((row) => row.detail)
      .join("\n");
    expect(plan).toMatch(/submissions_message .*bot_id=\? AND .*?=\?/);
    expect(plan).toMatch(/SEARCH .*\(request_id=\?\)/);
    expect(plan).toMatch(/SEARCH .*\(id=\?\)/);
  } finally {
    store.close();
  }
});
