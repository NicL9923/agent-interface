// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { api, write } from "../../src/client-api";
import { TODAY_RECHECK_MS, TodayPanel } from "../../src/components/TodayPanel";
import type { TodayOverview } from "../../src/shared/experience";
import type { ReminderList } from "../../src/shared/reminders";
import { defaultPreferences, type Bootstrap, type Bot } from "../../src/shared/types";
import { advance, button, click, mountRoot, stubImmediateFrames, typeInto } from "../ui-harness";

vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.mocked(api).mockReset();
  vi.mocked(write).mockReset();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    configurable: true,
    value: vi.fn(),
  });
  stubImmediateFrames();
  ({ container, root } = mountRoot());
});

async function render(element: ReactElement) {
  await act(async () => root.render(element));
}

describe("TodayPanel recap and attention overview", () => {
  const bootstrap = {
    user: { id: "one", name: "One" },
    preferences: defaultPreferences,
    bots: [{ id: "ranch", name: "Ranch", activity: "idle" }],
  } as Bootstrap;
  it("shows every loaded recap event, opens the right assistant and marks only the loaded frontier", async () => {
    const generatedAt = "2026-10-02T02:00:00Z";
    const overview: TodayOverview = {
      generatedAt,
      frontier: "40",
      hasMore: true,
      since: "2026-10-01T02:00:00Z",
      unavailableBots: ["offline"],
      items: [
        {
          botId: "offline",
          botName: "Offline",
          activity: { state: "disconnected" },
          attention: [],
          files: [],
          error: "Unavailable",
        },
      ],
      events: Array.from({ length: 40 }, (_, index) => ({
        id: `e${index}`,
        botId: "ranch",
        kind: "completed",
        title: `Result ${index}`,
        occurredAt: generatedAt,
      })),
    };
    vi.mocked(api).mockResolvedValue(overview);
    vi.mocked(write).mockResolvedValue({ ok: true });
    const onOpen = vi.fn();
    await render(createElement(TodayPanel, { bootstrap, onOpen }));
    expect(container.textContent).not.toContain("working now");
    expect(container.textContent).toContain("Offline · Disconnected");
    expect(container.textContent).toContain("Result 0");
    expect(container.textContent).toContain("Result 39");
    await act(async () =>
      Array.from(container.querySelectorAll(".today-row"))
        .find((row) => row.querySelector("strong")?.textContent?.startsWith("Result 0"))!
        .dispatchEvent(new MouseEvent("click", { bubbles: true })),
    );
    expect(onOpen).toHaveBeenCalledWith("ranch");
    await click("Mark this page caught up");
    expect(write).toHaveBeenCalledWith(
      "/today/seen",
      { seenAt: generatedAt, frontier: "40" },
      "PUT",
    );
  });
  it("hides the catch-up action when the recap has no events or further pages", async () => {
    const generatedAt = "2026-10-02T02:00:00Z";
    vi.mocked(api).mockResolvedValue({
      generatedAt,
      frontier: "0",
      hasMore: false,
      since: generatedAt,
      unavailableBots: [],
      items: [],
      events: [],
    });
    vi.mocked(write).mockResolvedValue({ ok: true });
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    expect(container.textContent).toContain("caught up");
    expect(container.textContent).not.toContain("Mark caught up");
  });
  it("lets an empty filtered recap advance when another page still exists", async () => {
    const generatedAt = "2026-10-02T02:00:00Z";
    vi.mocked(api).mockResolvedValue({
      generatedAt,
      frontier: "40",
      hasMore: true,
      since: generatedAt,
      unavailableBots: [],
      items: [],
      events: [],
    });
    vi.mocked(write).mockResolvedValue({ ok: true });
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    expect(container.textContent).not.toContain("You're caught up");
    await click("Mark this page caught up");
    expect(write).toHaveBeenCalledWith(
      "/today/seen",
      { seenAt: generatedAt, frontier: "40" },
      "PUT",
    );
  });
  it("shows when this client last checked, since an unchanged recap keeps its original generatedAt", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-10-02T02:20:00Z"));
    // A 304 hands back the body loaded earlier, generated 20 minutes ago.
    vi.mocked(api).mockResolvedValue({
      generatedAt: "2026-10-02T02:00:00Z",
      frontier: "0",
      hasMore: false,
      since: "2026-10-01T02:00:00Z",
      unavailableBots: [],
      items: [],
      events: [],
    });
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    expect(container.querySelector(".today-timestamp")?.textContent).toBe("Checked just now");
  });
  it("leads with each request, distinguishes secure requests and lists an active assistant only once", async () => {
    const overview: TodayOverview = {
      generatedAt: "2026-10-02T02:00:00Z",
      frontier: "0",
      hasMore: false,
      since: "2026-10-01T02:00:00Z",
      unavailableBots: [],
      events: [],
      items: [
        {
          botId: "ranch",
          botName: "Ranch",
          activity: { state: "working" },
          files: [],
          attention: [
            {
              id: "question",
              kind: "clarify",
              title: "Add the gate reminder?",
              detail: "Notify the household",
            },
          ],
        },
        {
          botId: "secure",
          botName: "Bookkeeper",
          activity: { state: "blocked" },
          files: [],
          attention: [
            {
              id: "login",
              kind: "secure",
              title: "Sign in to your bank",
              detail: "Use a secure request",
            },
          ],
        },
        {
          botId: "garden",
          botName: "Garden planner",
          activity: { state: "thinking" },
          files: [],
          attention: [],
        },
      ],
    };
    vi.mocked(api).mockResolvedValue(overview);
    const onOpen = vi.fn();
    await render(createElement(TodayPanel, { bootstrap, onOpen }));
    const requests = container.querySelectorAll<HTMLButtonElement>(
      ".today-attention-list .today-row",
    );
    expect(requests).toHaveLength(2);
    expect(requests[0]!.querySelector("strong")?.textContent).toBe("Add the gate reminder?");
    expect(requests[0]!.textContent).toContain("Ranch · Question");
    expect(requests[1]!.textContent).toContain("Bookkeeper · Secure request");
    expect(requests[1]!.querySelector(".today-row-action")?.textContent).toBe("Review");
    expect(container.querySelectorAll(".today-row")).toHaveLength(3);
    expect(container.querySelector(".today-summary")?.textContent).toContain("1 working now");
    await act(async () => requests[1]!.click());
    expect(onOpen).toHaveBeenCalledWith("secure");
  });
  it("titles a question with what is asked, not the harness's header", async () => {
    const questions = [
      { id: "q1", prompt: "Which beds should get garlic?" },
      { id: "q2", prompt: "Order seed now?" },
      { id: "q3", prompt: "Mulch too?" },
    ];
    vi.mocked(api).mockResolvedValue({
      generatedAt: "2026-10-02T02:00:00Z",
      frontier: "0",
      hasMore: false,
      since: "2026-10-01T02:00:00Z",
      unavailableBots: [],
      events: [],
      items: [
        {
          botId: "ranch",
          botName: "Ranch",
          activity: { state: "waiting" },
          files: [],
          attention: [
            {
              id: "one",
              kind: "clarify",
              title: "Question",
              detail: "",
              questions: [questions[0]],
            },
          ],
        },
        {
          botId: "garden",
          botName: "Garden",
          activity: { state: "waiting" },
          files: [],
          attention: [{ id: "three", kind: "clarify", title: "Fall beds", detail: "", questions }],
        },
      ],
    });
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    expect(
      [...container.querySelectorAll(".today-attention-list .today-row strong")].map(
        (node) => node.textContent,
      ),
    ).toEqual(["Which beds should get garlic?", "Which beds should get garlic? (and 2 more)"]);
  });
  it("puts what blocks an assistant first, counts it one way and lists failures as problems", async () => {
    const task = (id: string, extra: object = {}) => ({
      id,
      botId: "ranch",
      title: id,
      notes: "",
      revision: 1,
      status: "working",
      updatedAt: "2026-10-01T12:00:00Z",
      ...extra,
    });
    const item = (botId: string, state: string, extra: object = {}) => ({
      botId,
      botName: botId,
      activity: { state },
      files: [],
      attention: [],
      ...extra,
    });
    vi.mocked(api).mockResolvedValue({
      generatedAt: "2026-10-02T02:00:00Z",
      frontier: "0",
      hasMore: false,
      since: "2026-10-01T02:00:00Z",
      unavailableBots: ["offline"],
      events: [],
      tasks: [
        task("Routine chore", { followUpAt: "2026-09-01T00:00:00Z" }),
        task("Pick a supplier", { status: "needs_input", followUpAt: "2026-09-02T00:00:00Z" }),
        task("Check the draft", { status: "ready_for_review" }),
        task("Mow"),
      ],
      items: [
        item("broken", "failed", {
          activity: { state: "failed", detail: "The sign-in failed." },
        }),
        item("offline", "disconnected", { error: "Open it to reconnect." }),
        item("bank", "blocked", {
          attention: [{ id: "login", kind: "secure", title: "Sign in to your bank", detail: "" }],
        }),
      ],
    });
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    const summary = container.querySelector(".today-summary")!.textContent;
    expect(summary).toContain("3 things need you");
    expect(summary).toContain("1 follow-up due");
    expect(summary).toContain("2 problems");
    expect(summary).not.toContain("working now");
    expect(
      [...container.querySelectorAll("h2, article strong, article h3, .today-row strong")]
        .map((node) => node.textContent)
        .filter((text) => text !== "Morning brief"),
    ).toEqual([
      "Needs you 3",
      "Sign in to your bank",
      "Pick a supplier",
      "Check the draft",
      "Problems 2",
      "The sign-in failed.",
      "Open it to reconnect.",
      "Reminders",
      "Follow-ups due 1",
      "Routine chore",
      "Other open tasks",
      "Mow",
      "Since you were away",
    ]);
  });
  it("names an assistant the server is still checking, claims nothing about its requests, and asks again until it is checked", async () => {
    vi.useFakeTimers();
    const base = {
      generatedAt: "2026-10-02T02:00:00Z",
      frontier: "0",
      hasMore: false,
      since: "2026-10-01T02:00:00Z",
      events: [],
    };
    const waiting: TodayOverview = {
      ...base,
      unavailableBots: ["patch"],
      items: [
        {
          botId: "patch",
          botName: "Patch",
          activity: { state: "idle" },
          attention: [],
          files: [],
          pending: true,
        },
      ],
    };
    const checked: TodayOverview = {
      ...base,
      unavailableBots: [],
      items: [
        {
          botId: "patch",
          botName: "Patch",
          activity: { state: "waiting" },
          attention: [{ id: "a1", kind: "clarify", title: "Run the backup", detail: "Approve?" }],
          files: [],
        },
      ],
    };
    vi.mocked(api).mockResolvedValue(waiting);
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    expect(container.textContent).toContain("Still checking Patch.");
    expect(container.textContent).toContain("No requests in checked assistants");
    expect(container.textContent).not.toContain("Couldn't check");
    const reads = () =>
      vi.mocked(api).mock.calls.filter(([path]) => String(path).startsWith("/today")).length;
    expect(reads()).toBe(1);
    // An unchanged answer is still pending, so it asks again.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TODAY_RECHECK_MS);
    });
    expect(reads()).toBe(2);
    vi.mocked(api).mockResolvedValue(checked);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TODAY_RECHECK_MS);
    });
    expect(reads()).toBe(3);
    expect(container.textContent).not.toContain("Still checking");
    expect(container.textContent).toContain("Run the backup");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(TODAY_RECHECK_MS * 3);
    });
    expect(reads()).toBe(3);
  });

  it("keeps disconnected assistants named and opens their conversation to reconnect", async () => {
    vi.mocked(api).mockResolvedValue({
      generatedAt: "2026-10-02T02:00:00Z",
      frontier: "0",
      hasMore: false,
      since: "2026-10-01T02:00:00Z",
      unavailableBots: ["ranch"],
      events: [],
      items: [
        {
          botId: "ranch",
          botName: "Ranch",
          activity: { state: "disconnected" },
          files: [],
          attention: [],
          error: "Could not read this conversation. Open it to reconnect.",
        },
      ],
    });
    const onOpen = vi.fn();
    await render(createElement(TodayPanel, { bootstrap, onOpen }));
    expect(container.querySelector(".today-summary")?.textContent).toContain("1 problem");
    expect(container.querySelector(".today-summary")?.textContent).toContain("0 things need you");
    const row = container.querySelector<HTMLButtonElement>(".today-problem-list .today-row")!;
    expect(row.querySelector("strong")?.textContent).toContain("Open it to reconnect");
    expect(row.textContent).toContain("Ranch · Disconnected");
    expect(row.querySelector(".today-row-action")?.textContent).toBe("Reconnect");
    await act(async () => row.click());
    expect(onOpen).toHaveBeenCalledWith("ranch");
  });
});

describe("TodayPanel inline triage, tasks, briefs, and follow-ups", () => {
  const mainBot: Bot = {
    id: "sage",
    name: "Sage",
    model: "claude-opus-5-5",
    shared: false,
    ownerId: "one",
    activity: "idle",
  };

  const bootstrap: Bootstrap = {
    user: { id: "one", name: "Nic", email: "nic@example.test" },
    household: [{ id: "one", name: "Nic", email: "nic@example.test" }],
    preferences: { ...defaultPreferences, mainBotId: "sage" },
    bots: [mainBot],
    connection: { connected: true },
    capabilities: {
      routines: { supported: true },
    } as unknown as Bootstrap["capabilities"],
    csrfToken: "csrf",
  };

  it("supports inline Today triage for confirmations, learning proposals, tasks, and morning briefs", async () => {
    const overview: TodayOverview = {
      generatedAt: "2026-11-26T14:00:00Z",
      frontier: "1",
      hasMore: false,
      since: "2026-11-25T14:00:00Z",
      unavailableBots: [],
      items: [],
      events: [],
      morningBrief: {
        botId: "sage",
        botName: "Sage",
        messageId: "brief-1",
        text: "Good morning! Your 9am call moved to 10am.",
        createdAt: "2026-11-26T13:30:00Z",
        cards: [],
      },
      confirmations: [
        {
          id: "conf-1",
          botId: "sage",
          botName: "Sage",
          kind: "send_email",
          title: "Send invoice reminder",
          summary: "Email accounting about #102",
          target: "billing@example.test",
          fields: [{ label: "Subject", value: "Invoice #102" }],
          status: "pending",
          decidedBy: null,
          decisionNote: null,
          createdAt: "2026-11-26T13:45:00Z",
          decidedAt: null,
        },
      ],
      tasks: [
        {
          id: "task-1",
          revision: 2,
          botId: "sage",
          botName: "Sage",
          title: "Draft vendor comparison",
          notes: "",
          status: "ready_for_review",
          summary: "Compared 3 bids; SunPeak is lowest.",
          sourceMessageId: null,
          createdBy: "bot:sage",
          createdAt: "2026-11-26T12:00:00Z",
          updatedAt: "2026-11-26T13:50:00Z",
          completedAt: null,
          completedBy: null,
        },
      ],
    };

    vi.mocked(api).mockResolvedValue(overview);
    vi.mocked(write).mockResolvedValue({ ok: true });

    await render(
      createElement(TodayPanel, {
        bootstrap,
        onOpen: vi.fn(),
        onOutputs: vi.fn(),
        onBrainDump: vi.fn(),
      }),
    );

    expect(container.textContent).toContain("Morning brief");
    expect(container.textContent).toContain("Your 9am call moved to 10am.");
    expect(container.textContent).toContain("Send invoice reminder");
    expect(container.textContent).toContain("Draft vendor comparison");
    expect(container.textContent).toContain("Ready for review");

    await click("Approve email");
    expect(write).toHaveBeenCalledWith("/bots/sage/confirmations/conf-1", { decision: "approved" });

    await click("Mark done");
    expect(write).toHaveBeenCalledWith("/tasks/task-1", { revision: 2, status: "done" }, "PATCH");
  });

  it("retains draft edits across Today refreshes and retries only the unanswered assignment", async () => {
    const task = {
      id: "assign",
      botId: "sage",
      title: "Inspect fence",
      notes: "Original",
      revision: 1,
      status: "working",
      delivery: "failed",
      deliverySender: "one",
      updatedAt: "2026-11-26T12:00:00Z",
    };
    const overview = {
      generatedAt: "2026-11-26T12:00:00Z",
      since: "2026-11-26T11:00:00Z",
      frontier: "1",
      hasMore: false,
      items: [],
      events: [],
      unavailableBots: [],
      tasks: [task],
    };
    vi.mocked(api).mockResolvedValue(overview);
    vi.mocked(write).mockResolvedValue({});
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    expect(container.textContent).toContain("Delivery failed");
    expect(container.textContent).not.toContain("All clear");
    vi.mocked(api).mockResolvedValue({ ...overview, tasks: [{ ...task, delivery: "accepted" }] });
    await click("Retry delivery");
    expect(write).toHaveBeenCalledWith(
      "/tasks/assign",
      { revision: 1, retryDelivery: true },
      "PATCH",
    );
    await click("More");
    await click("Edit task");
    const field = container.querySelector<HTMLInputElement>('[aria-label="Task notes"]')!;
    await typeInto(field, "Unsaved notes");
    vi.mocked(api).mockResolvedValue({
      ...overview,
      tasks: [{ ...task, delivery: "accepted", revision: 2, notes: "Feedback from phone" }],
    });
    await click("Refresh");
    expect(field.value).toBe("Unsaved notes");
    expect(button("Save").disabled).toBe(true);
    await click("Cancel");
    expect(container.textContent).toContain("Feedback from phone");
  });

  // Tests here answer every read with one object, so it also carries Today's empty reminders.
  const today: TodayOverview & ReminderList = {
    you: "one",
    members: [],
    reminders: [],
    generatedAt: "2026-11-26T14:00:00Z",
    since: "2026-11-25T14:00:00Z",
    frontier: "1",
    hasMore: false,
    items: [],
    events: [],
    unavailableBots: [],
  };
  const source = { botId: "sage", botName: "Sage", messageId: "brief-1" };
  const email = {
    type: "email" as const,
    id: "vet",
    title: "Vet visit",
    subject: "Appointment",
    body: "Meet Friday",
  };
  const proposal = {
    type: "event" as const,
    id: "visit",
    title: "Visit clinic",
    start: "2026-11-27T14:30:00Z",
  };
  const task = {
    id: "fence",
    revision: 4,
    botId: "sage",
    title: "Check fence",
    notes: "",
    status: "working" as const,
    summary: null,
    sourceMessageId: null,
    createdBy: "one",
    createdAt: today.since,
    updatedAt: today.generatedAt,
    completedAt: null,
    completedBy: null,
  };

  it.each(["working", "done"])(
    "confirms deletion of a %s task and rejects a stale confirmation",
    async (status) => {
      let current = { ...task, status };
      vi.mocked(api).mockImplementation(async (url) =>
        url === "/tasks?status=done"
          ? { tasks: [current] }
          : { ...today, tasks: status === "done" ? [] : [current] },
      );
      vi.mocked(write).mockResolvedValue({ ok: true });
      await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
      if (status === "done") await click("Completed tasks");
      await click("More");
      const trigger = button("Delete task");
      trigger.focus();
      await click("Delete task");
      const dialog = () => container.querySelector("dialog")!;
      expect(dialog().textContent).toContain("Check fence");
      expect(document.activeElement).toBe(button("Keep task", dialog()));
      await click("Keep task");
      expect(document.activeElement).toBe(trigger);
      expect(write).not.toHaveBeenCalled();
      await click("Delete task");
      current = { ...current, revision: 5, title: "Check gate" };
      await click("Refresh");
      expect(button("Delete task", dialog()).disabled).toBe(true);
      expect(dialog().textContent).toContain("Check gate");
      await click("Keep task");
      expect(write).not.toHaveBeenCalled();
      await click("Delete task");
      await click("Delete task", dialog());
      expect(write).toHaveBeenCalledWith("/tasks/fence?revision=5", {}, "DELETE");
    },
  );

  it("names the assignment audience and keeps edits local to the task", async () => {
    vi.mocked(api).mockResolvedValue(today);
    vi.mocked(write).mockResolvedValue({ task });
    await render(
      createElement(TodayPanel, {
        bootstrap: { ...bootstrap, bots: [{ ...mainBot, shared: true }] },
        onOpen: vi.fn(),
      }),
    );
    await click("+ New task");
    expect(container.textContent).toContain("Shared with your household");
    await typeInto(
      container.querySelector<HTMLInputElement>('[aria-label="Task title"]')!,
      task.title,
    );
    vi.mocked(api).mockResolvedValue({ ...today, tasks: [task] });
    await click("Assign to Sage");
    expect(write).toHaveBeenCalledWith("/tasks", {
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      botId: "sage",
      title: task.title,
      notify: true,
    });
    expect(container.textContent).toContain("No new recap results");
    await click("More");
    await click("Edit task");
    expect(container.textContent).toContain("Edits update the task only");
    await typeInto(
      container.querySelector<HTMLInputElement>('[aria-label="Task notes"]')!,
      "Cedar",
    );
    await click("Save");
    expect(write).toHaveBeenLastCalledWith(
      "/tasks/fence",
      { revision: 4, title: task.title, notes: "Cedar" },
      "PATCH",
    );
  });

  it("assigns a new task to a remaining assistant when the chosen one is removed", async () => {
    vi.mocked(api).mockResolvedValue(today);
    vi.mocked(write).mockResolvedValue({ task });
    const barn: Bot = { ...mainBot, id: "barn", name: "Barn" };
    const panel = (bots: Bot[]) =>
      createElement(TodayPanel, { bootstrap: { ...bootstrap, bots }, onOpen: vi.fn() });
    await render(panel([mainBot, barn]));
    await click("+ New task");
    await render(panel([barn]));
    await typeInto(
      container.querySelector<HTMLInputElement>('[aria-label="Task title"]')!,
      task.title,
    );
    await click("Assign to Barn");
    expect(write).toHaveBeenCalledWith("/tasks", {
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      botId: "barn",
      title: task.title,
      notify: true,
    });
  });

  it("reuses the same requestId when retrying a failed task submit and replaces it when the text changes", async () => {
    vi.mocked(api).mockResolvedValue(today);
    vi.mocked(write)
      .mockRejectedValueOnce(new Error("Connection dropped"))
      .mockRejectedValueOnce(new Error("Still dropped"))
      .mockResolvedValueOnce({ task });
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    await click("+ New task");
    const titleInput = container.querySelector<HTMLInputElement>('[aria-label="Task title"]')!;
    await typeInto(titleInput, "Check gate");
    await click("Assign to Sage");
    await click("Assign to Sage");
    const firstId = (vi.mocked(write).mock.calls[0]?.[1] as { requestId?: string })?.requestId;
    const retryId = (vi.mocked(write).mock.calls[1]?.[1] as { requestId?: string })?.requestId;
    expect(firstId).toMatch(/^[0-9a-f-]{36}$/);
    expect(retryId).toBe(firstId);

    await typeInto(titleInput, "Check back gate");
    await click("Assign to Sage");
    const editedId = (vi.mocked(write).mock.calls[2]?.[1] as { requestId?: string })?.requestId;
    expect(editedId).toMatch(/^[0-9a-f-]{36}$/);
    expect(editedId).not.toBe(firstId);
  });

  it.each([
    ["Reopen", { reopen: true }],
    ["Ask to resume", { resume: true }],
  ] as const)("sends the distinct %s command from completed tasks", async (action, change) => {
    vi.mocked(api).mockImplementation(async (url) =>
      url === "/tasks?status=done" ? { tasks: [{ ...task, status: "done" }] } : today,
    );
    vi.mocked(write).mockResolvedValue({ task });
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    await click("Completed tasks");
    await click(action);
    expect(write).toHaveBeenCalledWith("/tasks/fence", { revision: 4, ...change }, "PATCH");
  });

  it("separates the check-in schedule from quiet notifications and a timed alarm", async () => {
    const preferences = {
      ...bootstrap.preferences,
      checkIns: { enabled: true, everyHours: 2, timezone: "America/Chicago" },
      notifications: { timezone: "UTC", quietStart: "12:00", quietEnd: "14:00", batchMinutes: 5 },
    };
    vi.mocked(api).mockResolvedValue({
      ...today,
      tasks: [{ ...task, followUpAt: "2026-11-27T04:00:00Z" }],
    });
    await render(
      createElement(TodayPanel, { bootstrap: { ...bootstrap, preferences }, onOpen: vi.fn() }),
    );
    await click("Reschedule");
    expect(container.textContent).toContain("Check-ins pause during quiet hours");
    expect(container.textContent).toContain("add a reminder");
    const local = new Date("2026-11-27T13:00:00Z");
    await typeInto(
      container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!,
      new Date(local.getTime() - local.getTimezoneOffset() * 60000).toISOString().slice(0, 16),
    );
    expect(container.textContent).toContain("Check-ins run about every 2 hours");
    expect(container.textContent).toContain("Notifications are quiet");
  });

  it("shows one next action for a due question and browses the rest of the open tasks", async () => {
    const question = { ...task, status: "needs_input", followUpAt: "2020-01-01T00:00:00Z" };
    vi.mocked(api).mockImplementation(async (url) =>
      url === "/tasks?status=open&offset=50"
        ? { tasks: [{ ...task, id: "last", title: "Last task" }] }
        : {
            ...today,
            tasks: [question],
            taskCounts: { open: 51, completed: 2, due: 1, decisions: 0 },
            nextTaskOffset: 50,
          },
    );
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    const summary = container.querySelector(".today-summary")!;
    expect(summary.textContent).toContain("51 open tasks");
    // A due question is one thing needing you, not also a follow-up.
    expect(summary.textContent).toContain("1 thing needs you");
    expect(summary.textContent).toContain("0 follow-ups due");
    const card = container.querySelector("article")!;
    expect(card.querySelector("button")?.textContent).toBe("Reply");
    expect(card.textContent).not.toContain("Delete");
    await click("Later", card);
    expect(card.textContent).toContain("Check-ins are off");
    await click("Cancel", card);
    await click("Show more open tasks");
    expect(container.textContent).toContain("Last task");
    expect(container.querySelectorAll("h3")).toHaveLength(0);
    expect(container.querySelector("h2")?.textContent).toContain("Needs you 1");
  });

  it("reviews individual proposals from the brief, keeping source navigation and external handoff separate", async () => {
    const cards = [email, proposal];
    const morningBrief = {
      ...source,
      createdAt: today.generatedAt,
      cards,
      text:
        "Your plans for Friday.\n\n~~~agent-ui\n" +
        JSON.stringify({ version: 1, cards }) +
        "\n~~~\n\nBring records.\n\n~~~wildbots-html\nunfinished widget",
    };
    const event = { ...source, card: proposal };
    vi.mocked(api).mockResolvedValue({
      ...today,
      morningBrief,
      readyDrafts: [{ ...source, card: email, previous: { ...email, body: "Meet Monday" } }, event],
    });
    const onOpenMessage = vi.fn();
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn(), onOpenMessage }));
    expect(container.querySelector(".today-summary")?.textContent).toContain("2 things need you");
    expect(container.textContent).toContain("Your plans for Friday.");
    expect(container.querySelectorAll('a[href^="mailto:"]')).toHaveLength(1);
    expect(container.querySelector("ins")?.textContent).toContain("Friday");
    expect(container.querySelector("del")?.textContent).toContain("Monday");
    const brief = container.querySelector(".today-brief")!;
    expect(brief.textContent).toContain("Bring records.");
    expect(brief.textContent).not.toContain("unfinished widget");
    expect(brief.textContent).not.toContain("Visit clinic");
    expect(brief.textContent).not.toContain("Meet Friday");
    await click("Open source");
    expect(onOpenMessage).toHaveBeenCalledWith("sage", "brief-1");
    expect(write).not.toHaveBeenCalled();

    vi.mocked(write).mockResolvedValue({ ok: true });
    vi.mocked(api).mockResolvedValue({ ...today, morningBrief, readyDrafts: [event] });
    await click("Mark reviewed");
    expect(write).toHaveBeenCalledWith(
      "/today/reviewed",
      { botId: "sage", messageId: "brief-1", cardId: "vet" },
      "PUT",
    );
    expect(container.querySelector(".today-summary")?.textContent).toContain("1 thing needs you");
    expect(container.querySelector('a[href^="mailto:"]')).toBeNull();
    expect(container.textContent).toContain("Visit clinic");
    await click("Open source");
    expect(onOpenMessage).toHaveBeenLastCalledWith("sage", "brief-1");
    vi.mocked(api).mockResolvedValue({ ...today, morningBrief });
    await click("Mark reviewed");
    expect(write).toHaveBeenLastCalledWith(
      "/today/reviewed",
      { botId: "sage", messageId: "brief-1", cardId: "visit" },
      "PUT",
    );
    expect(container.textContent).not.toContain("Visit clinic");
    expect(container.textContent).toContain("All clear");
  });

  it("guards double review, keeps failures retryable, and accepts a newer draft with the same card ID", async () => {
    const entry = { ...source, card: email };
    vi.mocked(api).mockResolvedValue({ ...today, readyDrafts: [entry] });
    let rejectReview!: (error: Error) => void;
    vi.mocked(write).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectReview = reject;
        }),
    );
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    const review = button("Mark reviewed");
    await act(async () => {
      review.click();
      review.click();
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(review.disabled).toBe(true);
    await act(async () => rejectReview(new Error("No connection")));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("No connection");
    vi.mocked(write).mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
    await click("Mark reviewed");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Could not mark");
    vi.mocked(api).mockResolvedValue({
      ...today,
      readyDrafts: [{ ...entry, messageId: "next", card: { ...email, body: "Now Saturday" } }],
    });
    await click("Mark reviewed");
    expect(container.textContent).toContain("Now Saturday");
    expect(container.textContent).not.toContain("No connection");
  });

  it("keeps acknowledged changes if an old poll finishes after the next refresh fails", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(today.generatedAt));
    const original = {
      ...today,
      tasks: [task],
      readyDrafts: [
        { ...source, card: email },
        { ...source, card: proposal },
      ],
    };
    let finishPoll!: () => void;
    vi.mocked(api)
      .mockResolvedValueOnce(original)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishPoll = () => resolve(original);
          }),
      )
      .mockRejectedValue(new Error("Refresh failed"));
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    await advance(30_000);
    vi.mocked(write).mockResolvedValueOnce({ ok: true });
    await click("Mark reviewed");
    await act(async () => finishPoll());
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Refresh failed");
    expect(container.textContent).not.toContain("Vet visit");
    expect(container.textContent).toContain("Visit clinic");

    const saved = { ...task, revision: 5, followUpAt: new Date(2026, 10, 25, 10).toISOString() };
    vi.mocked(write).mockResolvedValueOnce({ task: saved });
    await click("Follow up");
    await typeInto(
      container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!,
      "2026-11-25T10:00",
    );
    await click("Save follow-up");
    expect(container.querySelector(".today-summary")?.textContent).toContain("1 follow-up due");
    await click("Reschedule");
    vi.mocked(write).mockResolvedValueOnce({ task: { ...task, revision: 6, followUpAt: null } });
    await click("Clear follow-up");
    expect(write).toHaveBeenLastCalledWith(
      "/tasks/fence",
      { revision: 5, followUpAt: null },
      "PATCH",
    );
  });

  it("counts a follow-up when due, below what needs you, even if the server returns an unchanged overview", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-26T13:59:59Z"));
    vi.mocked(api).mockResolvedValue({
      ...today,
      readyDrafts: [{ ...source, card: proposal }],
      events: [
        {
          botId: "sage",
          id: "done",
          kind: "completed",
          title: "Report ready",
          occurredAt: today.generatedAt,
        },
      ],
      tasks: [
        { ...task, id: "later", title: "Routine work" },
        { ...task, followUpAt: today.generatedAt },
        { ...task, id: "review", title: "Review plan", status: "needs_input" },
      ],
    });
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    const summary = container.querySelector(".today-summary")!;
    expect(summary.textContent).toContain("2 things need you");
    expect(summary.textContent).toContain("0 follow-ups due");
    expect(summary.textContent).toContain("1 new result");
    expect(container.querySelector("article")?.textContent).toContain("Review plan");
    await click("Reschedule");
    const picker = container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    await typeInto(picker, "2026-12-01T16:10");
    await advance(1000);
    expect(container.querySelector<HTMLInputElement>('input[type="datetime-local"]')?.value).toBe(
      "2026-12-01T16:10",
    );
    expect(summary.textContent).toContain("1 follow-up due");
    expect(container.querySelector("article")?.textContent).toContain("Review plan");
    await click("1 follow-up due", summary);
    expect(document.activeElement?.textContent).toContain("Check fence");
    expect(document.activeElement?.textContent).toContain("Follow-up due");
    await click("2 things need you", summary);
    expect(document.activeElement?.textContent).toBe("Needs you 2");
    await click("1 new result", summary);
    expect(document.activeElement?.textContent).toContain("Since you were away");
  });

  it("saves local follow-ups with the opening revision, blocks stale edits, reschedules and clears", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 10, 26, 8, 31, 56));
    const local = "2026-11-27T09:15";
    const followUpAt = new Date(2026, 10, 27, 9, 15).toISOString();
    const picker = () => container.querySelector<HTMLInputElement>('input[type="datetime-local"]')!;
    const overview = (revision: number, at?: string) => ({
      ...today,
      tasks: [{ ...task, revision, followUpAt: at }],
    });
    vi.mocked(api).mockResolvedValue(overview(4));
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    await click("Follow up");
    expect(picker().value).toBe("2026-11-27T08:31");
    await typeInto(picker(), "");
    expect(button("Save follow-up").disabled).toBe(true);
    await typeInto(picker(), local);
    vi.mocked(api).mockResolvedValue(overview(5));
    await click("Refresh");
    expect(picker().value).toBe(local);
    expect(button("Save follow-up").disabled).toBe(true);
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("task changed");
    await click("Cancel");
    expect(write).not.toHaveBeenCalled();
    await click("Follow up");
    await typeInto(picker(), local);
    vi.mocked(write).mockRejectedValueOnce(new Error("Offline"));
    await click("Save follow-up");
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Offline");
    expect(picker().value).toBe(local);
    vi.mocked(api).mockResolvedValue(overview(6, followUpAt));
    vi.mocked(write).mockResolvedValueOnce({ task: overview(6, followUpAt).tasks[0] });
    const save = button("Save follow-up");
    await act(async () => {
      save.click();
      save.click();
    });
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith("/tasks/fence", { revision: 5, followUpAt }, "PATCH");
    await click("Reschedule");
    expect(picker().value).toBe(local);
    await typeInto(picker(), "2027-06-02T14:30");
    const next = new Date(2027, 5, 2, 14, 30).toISOString();
    vi.mocked(api).mockResolvedValue(overview(7, next));
    vi.mocked(write).mockResolvedValueOnce({ task: overview(7, next).tasks[0] });
    await click("Save follow-up");
    expect(write).toHaveBeenLastCalledWith(
      "/tasks/fence",
      { revision: 6, followUpAt: next },
      "PATCH",
    );
    await click("Reschedule");
    vi.mocked(api).mockResolvedValue(overview(8));
    vi.mocked(write).mockResolvedValueOnce({ task: overview(8).tasks[0] });
    await click("Clear follow-up");
    expect(write).toHaveBeenLastCalledWith(
      "/tasks/fence",
      { revision: 7, followUpAt: null },
      "PATCH",
    );
    expect(container.textContent).not.toContain("Reschedule");
  });

  it("exposes aria-expanded and aria-controls on inline Today clarification rows", async () => {
    vi.mocked(api).mockResolvedValue({
      generatedAt: "2026-11-26T14:00:00Z",
      frontier: "1",
      hasMore: false,
      since: "2026-11-25T14:00:00Z",
      unavailableBots: [],
      items: [
        {
          botId: "sage",
          botName: "Sage",
          activity: { state: "waiting" },
          approvals: [],
          attention: [
            {
              id: "q1",
              kind: "clarify",
              title: "Which barn?",
              detail: "North or south barn?",
              questions: [{ id: "q1", header: "Barn", prompt: "Which barn?" }],
            },
          ],
          files: [],
        },
      ],
      events: [],
    });
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    const rowButton = container.querySelector<HTMLButtonElement>(".today-attention-entry button")!;
    expect(rowButton.getAttribute("aria-expanded")).toBe("false");
    const panelId = rowButton.getAttribute("aria-controls");
    expect(panelId).toBeTruthy();
    expect(document.getElementById(panelId!)).toBeNull();

    await act(async () => rowButton.click());
    expect(rowButton.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(panelId!)).not.toBeNull();
  });

  it("WEB-09b: keeps newer task input typed while a task creation save is in flight", async () => {
    let resolveCreate!: (value: unknown) => void;
    vi.mocked(api).mockResolvedValue({
      generatedAt: "2026-11-26T14:00:00Z",
      frontier: "1",
      hasMore: false,
      since: "2026-11-25T14:00:00Z",
      unavailableBots: [],
      items: [],
      events: [],
      tasks: [],
    });
    vi.mocked(write).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    await render(createElement(TodayPanel, { bootstrap, onOpen: vi.fn() }));
    await click("+ New task");
    const title = () => container.querySelector<HTMLInputElement>('[aria-label="Task title"]')!;
    await typeInto(title(), "First task");
    await act(async () => title().form!.requestSubmit());
    await typeInto(title(), "Second task");
    await act(async () => resolveCreate({ task: { id: "t1" } }));
    expect(container.querySelector(".today-task-form")).not.toBeNull();
    expect(title().value).toBe("Second task");
  });
});
