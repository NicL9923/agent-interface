// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import type { HarnessDriver } from "../../src/server/harness/driver.js";
import { createMaintenanceScheduler } from "../../src/server/harness/maintenance.js";
import { Store } from "../../src/server/store.js";
import type { ManagedBotRecord } from "../../src/shared/harness.js";

const stores: Store[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) store.close();
});

const BOT = "ranch";
const noChanges = '{"memoryOps":[],"skillOps":[]}';
/** An answer that satisfies whichever background prompt it was given. */
const answered = (prompt: string, changes = noChanges, summary = "### Ongoing context\n- Fine.") =>
  prompt.includes("<summary>")
    ? `<summary>\n${summary}\n</summary>\n<changes>\n${changes}\n</changes>`
    : prompt.includes('"memoryOps"')
      ? changes
      : summary;

function setup(answer: (prompt: string) => string = (prompt) => answered(prompt)) {
  const store = new Store(":memory:");
  stores.push(store);
  // Cleaning is its own weekly pass; these tests are about reviewing the conversation.
  store.memory.updateSettings(BOT, { lastPrunedAt: Date.now() });
  const prompts: string[] = [];
  const logs: { stage?: unknown; message: string }[] = [];
  const bot = { id: BOT, shared: true } as ManagedBotRecord;
  const scheduler = createMaintenanceScheduler({
    store,
    clock: Date.now,
    isClosed: () => false,
    isDeleting: () => false,
    getBot: () => bot,
    driverFor: () => ({}) as HarnessDriver,
    runOneShotPrompt: async (_bot, _prefix, prompt) => {
      prompts.push(prompt);
      return answer(prompt);
    },
    logStage: (_level, context, message) => logs.push({ ...context, message }),
  });
  let sent = 0;
  const say = (count: number, text = (index: number) => `message ${index}.`, role = "user") => {
    store.transcripts.appendMessages(
      BOT,
      Array.from({ length: count }, () => {
        const index = sent++;
        return {
          id: `m${index}`,
          role: role as "user",
          text: text(index),
          createdAt: new Date().toISOString(),
          ...(role === "user" ? { sender: { id: "sam", name: "Sam" } } : {}),
        };
      }),
      "harness",
    );
  };
  /** Runs one pass to its end. */
  const pass = async (options?: { forceFlush?: boolean }) => {
    scheduler.schedule(BOT, options);
    await scheduler.settled(BOT);
  };
  /** Which messages the prompts quoted, in the order they were quoted. */
  const quoted = () =>
    prompts.flatMap((prompt) =>
      [...prompt.matchAll(/message (\d+)\./g)].map((match) => Number(match[1])),
    );
  return { store, prompts, logs, say, pass, quoted };
}

const range = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => from + i);
const long = (index: number) => `message ${index}. ${"about the orchard fence ".repeat(120)}`;

it("stops calling the model once a pass reaches the monthly limit", async () => {
  const { store, prompts, say, pass } = setup((prompt) => {
    store.usage.recordTurnUsage({
      botId: BOT,
      source: "learning",
      inputTokens: 1000,
      outputTokens: 1,
    });
    return answered(prompt);
  });
  store.usage.setBackgroundLimit(1000);
  say(30, long);
  await pass({ forceFlush: true });
  expect(prompts).toHaveLength(1);
});

it("leaves another member's private turns out of a checkpoint that is catching up", async () => {
  const { store, prompts, say, pass } = setup();
  say(2);
  store.transcripts.appendMessages(
    BOT,
    [
      {
        id: "relayed",
        role: "user",
        text: "orchard secret",
        origin: {
          kind: "agent",
          visibility: "activity",
          name: "Orchard",
          handle: "orchard",
          privateTo: ["local-one"],
        },
      },
    ],
    "harness",
  );
  say(2);
  // Learning is ahead, so only the checkpoint reads these.
  store.sessions.saveMaintenanceCursors(BOT, {
    learnedSeq: 100,
    checkpointSeq: 0,
    learningFailures: 0,
    checkpointFailures: 0,
  });
  await pass({ forceFlush: true });
  expect(prompts.join()).toContain("message 0.");
  expect(prompts.join()).not.toContain("orchard secret");
});

describe("background review of a conversation", () => {
  it("asks once for both the checkpoint and what to remember", async () => {
    const { store, prompts, say, pass } = setup((prompt) =>
      answered(
        prompt,
        '{"memoryOps":[{"op":"add","kind":"user","key":"sam.tea","content":"Sam drinks tea.","reason":"Said so."}],"skillOps":[]}',
        "### Ongoing context\n- Tea.",
      ),
    );
    store.memory.updateSettings(BOT, { autoApply: true });
    say(20);
    await pass();
    expect(prompts).toHaveLength(1);
    expect(store.sessions.getSummary(BOT)?.summaryMarkdown).toBe("### Ongoing context\n- Tea.");
    expect(store.memory.entry(BOT, "sam.tea")?.content).toBe("Sam drinks tea.");
  });

  it("reviews every message oldest first, in capped batches, without skipping any", async () => {
    const { prompts, say, pass, quoted } = setup();
    say(30, long);
    for (let turn = 0; turn < 4; turn++) await pass({ forceFlush: true });
    expect(quoted()).toEqual(range(0, 30));
    expect(prompts.length).toBeGreaterThan(1);
    for (const prompt of prompts) expect(prompt.length).toBeLessThan(45_000);
  });

  it("does not count tool results toward the number of new messages", async () => {
    const { prompts, say, pass } = setup();
    say(10);
    say(40, () => "ls: barn.txt", "tool");
    await pass();
    expect(prompts).toEqual([]);
  });

  it("names who said each message", async () => {
    const { prompts, say, pass } = setup();
    say(20);
    await pass();
    expect(prompts[0]).toContain("[user (Sam)] message 0.");
  });

  it("starts an assistant that already has a long history near the present", async () => {
    const { say, pass, quoted } = setup();
    say(500);
    await pass();
    expect(quoted()).toEqual(range(460, 500));
  });

  it("keeps an unreadable batch for later, logs it, and gives up after three tries", async () => {
    let readable = false;
    const { store, logs, say, pass, quoted, prompts } = setup((prompt) =>
      readable ? answered(prompt) : "I cannot help with that.",
    );
    say(20);
    for (let attempt = 0; attempt < 3; attempt++) await pass();
    expect(quoted()).toEqual([0, 1, 2].flatMap(() => range(0, 20)));
    expect(logs.map((log) => log.stage)).toContain("maintenance.learning_review");
    expect(store.sessions.getSummary(BOT)).toBeUndefined();
    // The batch is skipped rather than retried for ever; later messages are still reviewed.
    prompts.length = 0;
    readable = true;
    say(20);
    await pass();
    expect(quoted()).toEqual(range(20, 40));
  });

  it("retries only the half of an answer it could not read", async () => {
    let calls = 0;
    const { store, prompts, say, pass } = setup((prompt) =>
      ++calls === 1
        ? "<summary>\n### Ongoing context\n- Kept.\n</summary>\n<changes>{broken</changes>"
        : answered(prompt),
    );
    say(20);
    await pass();
    expect(store.sessions.getSummary(BOT)?.summaryMarkdown).toBe("### Ongoing context\n- Kept.");
    await pass();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('"memoryOps"');
    expect(prompts[1]).not.toContain("<summary>");
    expect(prompts[1]).toContain("message 0.");
  });
});

describe("proposals a person has already seen", () => {
  const add = (key: string, content: string, extra = "") =>
    `{"memoryOps":[{"op":"add","kind":"user","key":"${key}","content":"${content}","reason":"Said so."${extra}}],"skillOps":[]}`;

  async function afterRejecting(changes: string) {
    let answer = add("sam.tea", "Sam drinks tea.");
    const review = setup((prompt) => answered(prompt, answer));
    review.say(20);
    await review.pass();
    const [proposal] = review.store.memory.listPending(BOT);
    review.store.memory.rejectProposal(BOT, proposal!.id, "user:sam");
    answer = changes;
    review.say(20);
    await review.pass();
    return review;
  }

  it("shows the reviewer what is waiting and what was turned down", async () => {
    const { prompts } = await afterRejecting(noChanges);
    expect(prompts[1]).toMatch(/turned down[\s\S]*sam\.tea[\s\S]*Sam drinks tea\./i);
  });

  it("does not propose a rejected fact again, even under another key", async () => {
    const { store } = await afterRejecting(add("sam.drink", "Sam drinks TEA"));
    expect(store.memory.listPending(BOT)).toEqual([]);
  });

  it("proposes it again when a person asked for it", async () => {
    const { store } = await afterRejecting(add("sam.tea", "Sam drinks tea.", ',"requested":true'));
    expect(store.memory.listPending(BOT).map((revision) => revision.name)).toEqual(["sam.tea"]);
  });

  it("does not queue the same fact twice while it waits", async () => {
    let key = "sam.tea";
    const { store, say, pass } = setup((prompt) => answered(prompt, add(key, "Sam drinks tea.")));
    say(20);
    await pass();
    key = "sam.drink";
    say(20);
    await pass();
    expect(store.memory.listPending(BOT).map((revision) => revision.name)).toEqual(["sam.tea"]);
  });
});
