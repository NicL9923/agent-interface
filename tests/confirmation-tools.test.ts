import { afterEach, expect, it } from "vitest";
import { createConfirmationMcpTools } from "../src/server/mcp/confirmation-tools.js";
import { Store } from "../src/server/store.js";

const stores: Store[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));

const request = { kind: "send_email", title: "Send", summary: "Send the update to the team" };

it.each([
  ["another tool's name", "action_delete", request, "Unknown confirmation tool."],
  [
    "an unsupported kind",
    "action_confirm",
    { ...request, kind: "fly" },
    "supported external action",
  ],
  ["a blank title", "action_confirm", { ...request, title: " " }, "confirmation title"],
  ["a blank summary", "action_confirm", { ...request, summary: " " }, "confirmation summary"],
])("asks a person nothing for %s", async (_case, name, args, reason) => {
  const store = new Store(":memory:");
  stores.push(store);
  const tools = createConfirmationMcpTools(store.confirmations, {
    turnOrigin: () => undefined,
    timeoutMs: 1,
  });
  const call = async () =>
    tools.callTool(
      { botId: "ranch", ownerId: "alice", shared: false, scheduled: false },
      name,
      args,
      new AbortController().signal,
    );
  const answer = await call().then(
    (result) => JSON.stringify(result),
    (error: Error) => error.message,
  );
  expect(answer).toContain(reason);
  expect(store.confirmations.listPendingForBots(["ranch"])).toEqual([]);
});
