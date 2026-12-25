// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api, write } from "../src/client-api";
import { TodayPanel } from "../src/components/TodayPanel";
import { OutputsPanel } from "../src/components/OutputsPanel";
import { BrainDumpDialog } from "../src/components/BrainDumpDialog";
import { ChannelCreateDialog } from "../src/components/ChannelCreateDialog";
import type { ReminderList } from "../src/shared/reminders";
import { BotDetails } from "../src/app/BotDetails";
import type { TodayOverview } from "../src/shared/experience";
import { defaultPreferences, type Bootstrap, type Bot } from "../src/shared/types";
import {
  advance,
  button,
  click,
  mountRoot,
  stubNativeDialogs,
  stubImmediateFrames,
  typeInto,
} from "./ui-harness";

vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../src/client-api")>()),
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
  stubNativeDialogs();
  stubImmediateFrames();
  ({ container, root } = mountRoot());
});

async function render(element: ReactElement) {
  await act(async () => root.render(element));
}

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
  await typeInto(container.querySelector<HTMLInputElement>('[aria-label="Task notes"]')!, "Cedar");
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

it("renders cross-assistant deliverables in OutputsPanel", async () => {
  vi.mocked(api).mockResolvedValue({
    items: [
      {
        id: "card:sage:m1:c1",
        kind: "card",
        botId: "sage",
        botName: "Sage",
        messageId: "m1",
        createdAt: "2026-11-26T12:00:00Z",
        title: "Follow-up with vet",
        subtitle: "Appointment",
        card: {
          id: "c1",
          type: "email",
          title: "Follow-up with vet",
          to: ["vet@example.test"],
          subject: "Appointment",
          body: "Confirming Friday at 2pm.",
        },
      },
      {
        id: "card:sage:m2:c2",
        kind: "card",
        botId: "sage",
        botName: "Sage",
        messageId: "m2",
        createdAt: "2026-11-26T13:00:00Z",
        title: "Bank inquiry",
        subtitle: "Wire transfer",
        card: {
          id: "c2",
          type: "email",
          title: "Bank inquiry",
          to: ["bank@example.test"],
          subject: "Wire transfer",
          body: "Checking status of the transfer.",
        },
      },
    ],
  });
  const onOpenMessage = vi.fn();
  await render(createElement(OutputsPanel, { bootstrap, onOpenMessage }));
  const mailtoLink = () => container.querySelector<HTMLAnchorElement>('a[href^="mailto:"]');
  expect(
    container.querySelector('[data-output="card:sage:m1:c1"]')?.getAttribute("aria-current"),
  ).toBe("true");
  expect(
    container.querySelector('[data-output="card:sage:m2:c2"]')?.getAttribute("aria-current"),
  ).toBeNull();
  expect(container.textContent).toContain("Follow-up with vet");
  expect(container.textContent).toContain("Confirming Friday at 2pm.");
  expect(mailtoLink()?.getAttribute("href")).toContain("mailto:vet@example.test");
  expect(mailtoLink()?.getAttribute("href")).toContain("Appointment");
  expect(mailtoLink()?.getAttribute("href")).toContain("Confirming%20Friday%20at%202pm.");

  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-output="card:sage:m2:c2"]')!.click();
  });
  expect(
    container.querySelector('[data-output="card:sage:m2:c2"]')?.getAttribute("aria-current"),
  ).toBe("true");
  expect(
    container.querySelector('[data-output="card:sage:m1:c1"]')?.getAttribute("aria-current"),
  ).toBeNull();
  expect(container.textContent).toContain("Checking status of the transfer.");
  expect(container.textContent).not.toContain("Confirming Friday at 2pm.");
  expect(mailtoLink()?.getAttribute("href")).toContain("mailto:bank@example.test");
  expect(mailtoLink()?.getAttribute("href")).toContain("Wire%20transfer");
  expect(mailtoLink()?.getAttribute("href")).toContain("Checking%20status%20of%20the%20transfer.");

  await act(async () => {
    container.querySelector<HTMLButtonElement>('[data-output="card:sage:m1:c1"]')!.click();
  });
  expect(container.textContent).toContain("Confirming Friday at 2pm.");
  expect(mailtoLink()?.getAttribute("href")).toContain("mailto:vet@example.test");

  await click("Open in chat");
  expect(onOpenMessage).toHaveBeenCalledWith("sage", "m1");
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

it("does not replay the previous Outputs search query after clearing and typing a new one", async () => {
  vi.useFakeTimers();
  try {
    vi.mocked(api).mockResolvedValue({ items: [] });
    await render(createElement(OutputsPanel, { bootstrap, onOpenMessage: vi.fn() }));
    const search = container.querySelector<HTMLInputElement>('input[type="search"]')!;

    await typeInto(search, "abc");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/deliverables?kind=all&q=abc");

    await typeInto(search, "");
    const callsAfterClear = vi.mocked(api).mock.calls.length;

    await typeInto(search, "x");
    const callsBeforeDebounce = vi
      .mocked(api)
      .mock.calls.slice(callsAfterClear)
      .map(([path]) => String(path));
    expect(callsBeforeDebounce).not.toContain("/deliverables?kind=all&q=abc");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/deliverables?kind=all&q=x");
  } finally {
    vi.useRealTimers();
  }
});

it("sends a structured brain dump prompt from BrainDumpDialog", async () => {
  vi.mocked(write).mockImplementation(async (_, body) => ({
    status: "accepted",
    requestId: (body as { requestId: string }).requestId,
  }));
  const onSubmitted = vi.fn();
  await render(
    createElement(BrainDumpDialog, {
      userId: "one",
      main: mainBot,
      voiceSupported: false,
      onClose: vi.fn(),
      onSubmitted,
    }),
  );
  const textarea = container.querySelector("textarea")!;
  await typeInto(textarea, "Book flights and email Sarah");
  await click("Triage with Sage");
  expect(write).toHaveBeenCalledWith(
    "/bots/sage/messages",
    expect.objectContaining({
      text: expect.stringContaining("[Brain dump triage]"),
    }),
  );
  expect(onSubmitted).toHaveBeenCalledWith("sage");
});

it("checks the same Brain dump receipt after reopening without asking twice", async () => {
  const onSubmitted = vi.fn();
  const capture = () =>
    render(
      createElement(BrainDumpDialog, {
        main: mainBot,
        userId: "one",
        voiceSupported: false,
        onSubmitted,
        onClose: vi.fn(),
      }),
    );
  await capture();
  await typeInto(container.querySelector("textarea")!, "Check the gate");
  vi.mocked(write).mockImplementation(async (_, body) => ({
    status: "uncertain",
    requestId: (body as { requestId: string }).requestId,
  }));
  await click("Triage with Sage");
  const id = (vi.mocked(write).mock.calls[0][1] as { requestId: string }).requestId;
  expect(onSubmitted).not.toHaveBeenCalled();
  await render(createElement("div"));
  await capture();
  expect(container.querySelector("textarea")!.value).toBe("Check the gate");
  vi.mocked(api).mockResolvedValue({ requestId: id, status: "accepted" });
  await click("Check delivery");
  expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/submissions/" + id);
  expect(write).toHaveBeenCalledTimes(1);
  expect(onSubmitted).toHaveBeenCalledWith("sage");
});

it("creates a topic channel from ChannelCreateDialog and toggles Morning Brief in BotDetails", async () => {
  vi.mocked(write).mockResolvedValue({
    channel: { botId: "finances", name: "#Finances" },
    bot: { id: "finances", name: "#Finances" },
  });
  const onCreated = vi.fn();
  await render(
    createElement(ChannelCreateDialog, {
      main: mainBot,
      onClose: vi.fn(),
      onCreated,
    }),
  );
  const input = container.querySelector("input")!;
  await typeInto(input, "Finances");
  await click("Create channel");
  expect(write).toHaveBeenCalledWith("/channels", {
    requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
    topic: "Finances",
  });
  expect(onCreated).toHaveBeenCalledWith("finances");

  const onMorningBrief = vi.fn().mockResolvedValue(bootstrap.preferences);
  await render(
    createElement(BotDetails, {
      boot: bootstrap,
      bot: mainBot,
      avatarState: "idle",
      conversation: null,
      connectionLost: false,
      editPreferences: vi.fn(),
      applyPreferences: vi.fn(),
      onCheckIns: vi.fn(),
      onMorningBrief,
      onSettings: vi.fn(),
      onFind: vi.fn(),
      onClose: vi.fn(),
    }),
  );
  expect(container.textContent).toContain("Morning brief");
});

it("reuses the same requestId when retrying a failed channel create and replaces it on edit", async () => {
  vi.mocked(write)
    .mockRejectedValueOnce(new Error("Lost connection"))
    .mockRejectedValueOnce(new Error("Still offline"))
    .mockResolvedValueOnce({
      channel: { botId: "budget", name: "#Budget" },
      bot: { id: "budget", name: "#Budget" },
    });
  const onCreated = vi.fn();
  await render(createElement(ChannelCreateDialog, { main: mainBot, onClose: vi.fn(), onCreated }));
  const input = container.querySelector("input")!;
  await typeInto(input, "Finances");
  await click("Create channel");
  await click("Create channel");
  const firstId = (vi.mocked(write).mock.calls[0]?.[1] as { requestId?: string })?.requestId;
  const retryId = (vi.mocked(write).mock.calls[1]?.[1] as { requestId?: string })?.requestId;
  expect(firstId).toMatch(/^[0-9a-f-]{36}$/);
  expect(retryId).toBe(firstId);

  await typeInto(input, "Budget");
  await click("Create channel");
  const editedId = (vi.mocked(write).mock.calls[2]?.[1] as { requestId?: string })?.requestId;
  expect(editedId).toMatch(/^[0-9a-f-]{36}$/);
  expect(editedId).not.toBe(firstId);
  expect(onCreated).toHaveBeenCalledWith("budget");
});
