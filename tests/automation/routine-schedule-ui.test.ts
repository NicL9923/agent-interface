// @vitest-environment jsdom
import { act, createElement } from "react";
import type { ReactElement } from "react";
import type { Root } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { api, ApiError, write } from "../../src/client-api";
import {
  RoutineEnhancements,
  RoutineSchedulePreview,
} from "../../src/components/RoutineEnhancements";
import { click, deferredReply, mountRoot, stubImmediateFrames } from "../ui-harness";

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
  stubImmediateFrames();
  ({ container, root } = mountRoot());
});

async function render(element: ReactElement) {
  await act(async () => root.render(element));
}

it("discards a schedule preview if the caller edited the schedule while it was loading", async () => {
  let resolve!: (value: unknown) => void;
  vi.mocked(write).mockReturnValue(
    new Promise((done) => {
      resolve = done;
    }),
  );
  const ready = vi.fn();
  await render(
    createElement(RoutineSchedulePreview, {
      botId: "ranch",
      schedule: "0 7 * * *",
      onReady: ready,
    }),
  );
  await click("Preview schedule");
  await render(
    createElement(RoutineSchedulePreview, {
      botId: "ranch",
      schedule: "0 8 * * *",
      onReady: ready,
    }),
  );
  await act(async () =>
    resolve({
      botId: "ranch",
      schedule: "0 7 * * *",
      timezone: "America/Chicago",
      kind: "cron",
      nextRuns: ["2026-10-02T12:00:00Z"],
    }),
  );
  expect(ready).not.toHaveBeenCalled();
  expect(container.querySelector("time")).toBeNull();
});
it("validates the chosen timezone and drops a pending preview on timezone-only edits", async () => {
  const schedule = "0 7 * * *";
  const ready = vi.fn();
  const show = (timezone: string) =>
    render(
      createElement(RoutineSchedulePreview, { botId: "ranch", schedule, timezone, onReady: ready }),
    );
  let resolve!: (value: unknown) => void;
  const old = {
    botId: "ranch",
    schedule,
    timezone: "America/Chicago",
    kind: "cron",
    nextRuns: ["2026-10-02T12:00:00Z"],
  };
  vi.mocked(write).mockReturnValueOnce(
    new Promise((done) => {
      resolve = done;
    }),
  );
  await show(old.timezone);
  await click("Preview schedule");
  expect(write).toHaveBeenCalledWith("/routines/preview", {
    botId: "ranch",
    schedule,
    timezone: old.timezone,
  });
  await show("Pacific/Honolulu");
  await act(async () => resolve(old));
  expect(ready).not.toHaveBeenCalled();
  expect(container.textContent).not.toContain(old.timezone);
  vi.mocked(write).mockResolvedValueOnce({
    ...old,
    timezone: "Pacific/Honolulu",
    nextRuns: ["2026-10-02T17:00:00Z"],
  });
  await click("Preview schedule");
  expect(container.textContent).toContain("Pacific/Honolulu");
  expect(ready).toHaveBeenCalled();
  await show("America/Chicago");
  expect(container.textContent).not.toContain("Pacific/Honolulu");
});

it.each([
  { botId: "another" },
  { schedule: "0 12 * * *" },
  { timezone: "America/Chicago" },
  { nextRuns: [] },
  { nextRuns: ["invalid"] },
])("refuses a mismatched or unusable schedule preview %o", async (changes) => {
  const input = { botId: "ranch", schedule: "0 7 * * *", timezone: "UTC" };
  const onReady = vi.fn();
  vi.mocked(write).mockResolvedValueOnce({
    ...input,
    kind: "cron",
    nextRuns: ["2026-10-02T07:00:00Z"],
    ...changes,
  });
  await render(createElement(RoutineSchedulePreview, { ...input, onReady }));
  await click("Preview schedule");
  expect(container.textContent).toContain("Could not confirm the schedule.");
  expect(onReady).not.toHaveBeenCalled();
});
it("renders schedules from a native system timezone abbreviation without crashing", async () => {
  vi.mocked(write).mockResolvedValue({
    botId: "ranch",
    schedule: "0 7 * * *",
    timezone: "CDT",
    kind: "cron",
    nextRuns: ["2026-10-02T12:00:00Z"],
  });
  await render(createElement(RoutineSchedulePreview, { botId: "ranch", schedule: "0 7 * * *" }));
  await click("Preview schedule");
  expect(container.textContent).toContain("Server timezone: CDT");
  expect(container.querySelector("ol")!.textContent).toContain("UTC");
});
it.each([
  [true, "2027-01-01T12:00:00Z", "This replaces the scheduled one-time run."],
  [false, "0 16 * * 0", "This routine stays paused."],
] as const)(
  "explains Run now for enabled=%s and %s before dispatch",
  async (enabled, schedule, impact) => {
    const routine = {
      id: "r2",
      botId: "ranch",
      name: "Dinner",
      schedule,
      prompt: "Plan meals",
      enabled,
    };
    const onRun = vi.fn();
    vi.mocked(write).mockResolvedValueOnce({ status: "completed", message: "Dinner is ready." });
    await render(createElement(RoutineEnhancements, { routine, userId: "one", onRun }));
    expect(container.textContent).toContain(impact);
    await click("Run now");
    expect(write).toHaveBeenCalledWith("/routines/r2/run", { requestId: expect.any(String) });
    expect(container.textContent).toContain("Run completed. Dinner is ready.");
    expect(onRun).toHaveBeenCalledTimes(enabled ? 1 : 0);
  },
);
it("persists a trial admission before dispatch and checks an uncertain run without starting another", async () => {
  const routine = {
    id: "r1",
    botId: "ranch",
    name: "Morning",
    schedule: "0 7 * * *",
    prompt: "Report",
    enabled: true,
  };
  vi.mocked(write).mockImplementation(async (_path, value) => {
    expect(localStorage.getItem("agent-interface:routine-trial:one:r1")).toBe(
      (value as { requestId: string }).requestId,
    );
    throw new Error("Timed out");
  });
  vi.mocked(api).mockRejectedValue(new ApiError("No receipt yet", 404));
  await render(createElement(RoutineEnhancements, { routine, userId: "one" }));
  const trial = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Run now",
  )!;
  expect(document.getElementById(trial.getAttribute("aria-describedby")!)?.textContent).toContain(
    "The next scheduled run stays in place.",
  );
  await click("Run now");
  const requestId = localStorage.getItem("agent-interface:routine-trial:one:r1");
  expect(requestId).toBeTruthy();
  expect(write).toHaveBeenCalledTimes(1);
  expect(
    Array.from(container.querySelectorAll("button")).some(
      (button) => button.textContent === "Run now",
    ),
  ).toBe(false);
  const statusButton = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Check run status",
  )!;
  expect(
    document.getElementById(statusButton.getAttribute("aria-describedby")!)?.textContent,
  ).toContain("Checking does not run it again.");
  expect(container.textContent).not.toContain("The next scheduled run stays in place.");
  await click("Check run status");
  expect(api).toHaveBeenCalledWith(`/routines/r1/runs/${requestId}`);
  expect(write).toHaveBeenCalledTimes(1);
  const retry = Array.from(container.querySelectorAll("button")).find(
    (button) => button.textContent === "Retry the same request",
  )!;
  expect(document.getElementById(retry.getAttribute("aria-describedby")!)?.textContent).toContain(
    "may run this routine",
  );
  expect(retry.getAttribute("aria-describedby")).not.toBe(
    statusButton.getAttribute("aria-describedby"),
  );
  await click("Retry the same request");
  expect(write).toHaveBeenLastCalledWith("/routines/r1/run", { requestId });
});

it("keeps Check run status enabled and preserves errors while a background status poll is in flight", async () => {
  vi.useFakeTimers();
  const routine = {
    id: "r1",
    botId: "ranch",
    name: "Morning check",
    schedule: "0 7 * * *",
    prompt: "Check fences",
    enabled: true,
  };
  localStorage.setItem("agent-interface:routine-trial:one:r1", "run-1");
  const pollReply = deferredReply<unknown>();
  vi.mocked(api)
    .mockResolvedValueOnce({ requestId: "run-1", status: "accepted" })
    .mockRejectedValueOnce(new Error("Temporary network hiccup"))
    .mockReturnValueOnce(pollReply.promise);

  await render(createElement(RoutineEnhancements, { routine, userId: "one" }));

  // Trigger an error via manual check so we can verify the background poll leaves it until settled.
  await click("Check run status");
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Temporary network hiccup",
  );

  // Advance 5 seconds to start the background poll while holding its response open.
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  const statusButton = Array.from(container.querySelectorAll("button")).find(
    (btn) => btn.textContent === "Check run status",
  );
  expect(statusButton).toBeDefined();
  expect(statusButton!.disabled).toBe(false);
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Temporary network hiccup",
  );

  // Once the quiet poll settles with a completed receipt, the error clears.
  await act(async () => {
    pollReply.resolve({ requestId: "run-1", status: "completed" });
  });
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(container.textContent).toContain("Run completed.");
});
