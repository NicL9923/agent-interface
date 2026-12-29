// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AdvancedRoutineFields } from "../src/components/AdvancedRoutineFields";
import { RoutineManager } from "../src/app/bot-settings/RoutineManager";
import { api, write, ApiError } from "../src/client-api";
import { limitMessage, ROUTINE_LIMITS } from "../src/shared/limits";
import type { Bootstrap, Routine } from "../src/shared/types";
import { typeInto } from "./ui-harness";
vi.mock("../src/client-api", async (original) =>
  (await import("./helpers/request-mock")).withRequest({
    ...(await original<typeof import("../src/client-api")>()),
    api: vi.fn(),
    write: vi.fn(),
  }),
);
let container: HTMLDivElement;
let root: Root;
let draft: Omit<Routine, "id">;
const initial = {
  botId: "shared",
  name: "Morning",
  prompt: "Check",
  schedule: "1h",
  enabled: true,
  model: "old-model",
  provider: "old-provider",
  skills: ["saved-skill"],
  script: "morning.py",
  contextFrom: ["self", "missing"],
};
function Editor() {
  const [value, setValue] = useState<Omit<Routine, "id">>(initial);
  draft = value;
  return createElement(AdvancedRoutineFields, {
    value,
    onChange: setValue,
    editing: "abc",
    routines: [
      { id: "def", botId: "shared", name: "Weather", prompt: "", schedule: "1h", enabled: true },
      { id: "private", botId: "other", name: "Private", prompt: "", schedule: "1h", enabled: true },
    ],
  });
}
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(api)
    .mockReset()
    .mockImplementation(
      async (path) =>
        (path.includes("models")
          ? {
              providers: [
                {
                  id: "connected",
                  name: "Connected",
                  authenticated: true,
                  models: [{ id: "chosen", name: "Chosen", available: true }],
                },
              ],
            }
          : path.includes("skills")
            ? [{ id: "weather", name: "Weather skill", enabled: true }]
            : [{ id: "file", name: "Files", enabled: true }]) as never,
    );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root.render(createElement(Editor)));
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});
async function open() {
  await act(async () => {
    const details = container.querySelector("details")!;
    details.open = true;
    details.dispatchEvent(new Event("toggle"));
  });
}
async function check(text: string) {
  const label = [...container.querySelectorAll("label")].find(
    (label) => label.textContent?.trim() === text,
  )!;
  await act(async () => label.querySelector("input")!.click());
}
it("loads on expansion without changing saved pins, skills, or continuity", async () => {
  expect(api).not.toHaveBeenCalled();
  await open();
  expect(draft).toEqual(initial);
  expect(container.textContent).toContain("saved-skill (saved, unavailable)");
  expect(container.textContent).toContain("missing (saved, unavailable)");
  expect(container.textContent).not.toContain("Private");
  await check("Weather");
  expect(draft.contextFrom).toEqual(["self", "missing", "def"]);
  await check("Run the script without a model");
  expect(draft).toMatchObject({
    noAgent: true,
    model: "old-model",
    skills: ["saved-skill"],
    contextFrom: ["self", "missing", "def"],
  });
});
it("lets users release model overrides explicitly", async () => {
  await open();
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Use assistant model and provider")!
      .click(),
  );
  expect(draft).toMatchObject({
    model: null,
    provider: null,
    skills: ["saved-skill"],
    contextFrom: ["self", "missing"],
  });
});
it("makes catalog failures retryable while preserving the draft", async () => {
  vi.mocked(api).mockRejectedValue(new Error("Disconnected"));
  await open();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("Disconnected");
  expect(draft).toEqual(initial);
  vi.mocked(api).mockResolvedValue([] as never);
  await act(async () =>
    [...container.querySelectorAll("button")]
      .find((button) => button.textContent === "Retry advanced choices")!
      .click(),
  );
  expect(container.textContent).toContain("No skills reported");
  expect(draft).toEqual(initial);
});

it("enforces field limits on profile script, routine name, custom schedule, and routine prompt counter", async () => {
  expect(limitMessage("Instructions are", 44_999, 50_000)).toBeNull();
  expect(limitMessage("Instructions are", 45_000, 50_000)).toBe("45,000 of 50,000 characters");
  expect(limitMessage("Instructions are", 50_001, 50_000)).toBe(
    "Instructions are 1 character over the 50,000 limit. Shorten the text to save.",
  );
  expect(limitMessage("Instructions are", 50_002, 50_000)).toBe(
    "Instructions are 2 characters over the 50,000 limit. Shorten the text to save.",
  );

  await open();
  const scriptInput = container.querySelector<HTMLInputElement>(
    'input[placeholder="reports/morning.py"]',
  )!;
  expect(scriptInput.maxLength).toBe(ROUTINE_LIMITS.script);

  const bootstrap = {
    user: { id: "u1", name: "Alex", email: "alex@example.test", role: "admin" },
    household: [{ id: "u1", name: "Alex" }],
    bots: [
      {
        id: "shared",
        name: "Household",
        model: "m",
        shared: true,
        activity: "idle",
      },
    ],
    preferences: {
      presentation: "advanced",
      theme: "system",
      favorites: [],
      sections: [],
      followBots: [],
    },
    capabilities: { routines: { supported: true } },
    connection: { connected: true },
    csrfToken: null,
  } as unknown as Bootstrap;

  vi.mocked(api).mockImplementation(async (path) => {
    if (path.includes("preview")) return { nextRuns: ["2026-10-02T08:00:00.000Z"] } as never;
    if (path.includes("groups")) return { rooms: [], routineDelivery: false } as never;
    return [] as never;
  });

  await act(async () =>
    root.render(
      createElement(RoutineManager, {
        botId: "shared",
        routines: [],
        reload: async () => {},
        bootstrap,
        advanced: true,
        actions: {
          busy: false,
          error: "",
          notice: "",
          setError: vi.fn(),
          setNotice: vi.fn(),
          run: vi.fn(),
        } as never,
      }),
    ),
  );

  const labels = [...container.querySelectorAll("label")];
  const nameInput = labels
    .find((l) => l.textContent?.trim().startsWith("Name"))!
    .querySelector("input")!;
  expect(nameInput.maxLength).toBe(ROUTINE_LIMITS.name);

  const scheduleSelect = labels
    .find((l) => l.textContent?.trim().startsWith("Schedule"))!
    .querySelector("select")!;
  await act(async () => {
    scheduleSelect.value = "Custom";
    scheduleSelect.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const customScheduleInput = container.querySelector<HTMLInputElement>("input.routine-schedule")!;
  expect(customScheduleInput.maxLength).toBe(ROUTINE_LIMITS.schedule);

  const promptArea = labels
    .find((l) => l.textContent?.trim().startsWith("Instructions"))!
    .querySelector("textarea")!;
  expect(promptArea.getAttribute("maxlength")).toBeNull();
  await typeInto(promptArea, "p".repeat(45_000));
  expect(container.textContent).toContain("45,000 of 50,000 characters");

  await typeInto(promptArea, "p".repeat(ROUTINE_LIMITS.prompt + 2));
  expect(promptArea.value.length).toBe(ROUTINE_LIMITS.prompt + 2);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(
    "Instructions are 2 characters over the 50,000 limit. Shorten the text to save.",
  );
  const submitButton = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(submitButton.disabled).toBe(true);
});

it("reuses one creation requestId across uncertain retries and resets it after success (WEB-04)", async () => {
  vi.useFakeTimers();
  const originalScrollIntoView = Object.getOwnPropertyDescriptor(
    Element.prototype,
    "scrollIntoView",
  );
  Object.defineProperty(Element.prototype, "scrollIntoView", {
    configurable: true,
    writable: true,
    value: vi.fn(),
  });
  try {
    const bootstrap = {
      user: { id: "u1", name: "Alex", email: "alex@example.test", role: "admin" },
      household: [{ id: "u1", name: "Alex" }],
      bots: [{ id: "shared", name: "Household", model: "m", shared: true, activity: "idle" }],
      preferences: {
        presentation: "simple",
        theme: "system",
        favorites: [],
        sections: [],
        followBots: [],
      },
      capabilities: { routines: { supported: true } },
      connection: { connected: true },
      csrfToken: null,
    } as unknown as Bootstrap;

    const posted: { requestId?: string; name?: string }[] = [];
    let failNext = true;
    vi.mocked(api).mockImplementation(async (path) => {
      if (path.includes("groups")) return { rooms: [], routineDelivery: false } as never;
      return [] as never;
    });
    vi.mocked(write)
      .mockReset()
      .mockImplementation(async (path, payload, method) => {
        if (path === "/routines/preview") {
          const body = payload as { botId: string; schedule: string; timezone?: string };
          return {
            botId: body.botId,
            schedule: body.schedule,
            timezone: body.timezone ?? "UTC",
            nextRuns: ["2026-10-02T08:00:00.000Z"],
          } as never;
        }
        if ((!method || method === "POST") && path === "/routines") {
          const body = payload as { requestId?: string; name?: string };
          posted.push(body);
          if (posted.length === 2)
            throw new ApiError("The routine was deleted", 409, "routine_request_deleted");
          if (failNext) {
            failNext = false;
            throw new Error("Timed out");
          }
          return {
            id: `routine-${posted.length}`,
            ...body,
          } as never;
        }
        throw new Error(`Unexpected write: ${method} ${path}`);
      });

    const run = vi.fn(async (work: () => Promise<unknown>) => {
      try {
        await work();
      } catch {
        /* simulate action error capture */
      }
    });

    const setError = vi.fn();
    await act(async () =>
      root.render(
        createElement(RoutineManager, {
          botId: "shared",
          routines: [],
          reload: async () => {},
          bootstrap,
          advanced: false,
          actions: {
            busy: false,
            error: "",
            notice: "",
            setError,
            setNotice: vi.fn(),
            run,
          } as never,
        }),
      ),
    );

    const waitForPreview = async () => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
    };

    // Pick the first preset recipe and wait for debounced preview.
    const preset = container.querySelector<HTMLButtonElement>(".routine-preset")!;
    await act(async () => preset.click());
    await waitForPreview();
    expect(vi.mocked(write).mock.calls.map((c) => c[0])).toContain("/routines/preview");
    expect(setError).not.toHaveBeenCalled();

    const submitButton = container.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitButton.disabled).toBe(false);
    // First attempt fails (timeout).
    await act(async () => {
      submitButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(run).toHaveBeenCalledTimes(1);
    expect(setError).not.toHaveBeenCalled();
    // Retry same payload -> must reuse the exact same requestId.
    await act(async () => {
      submitButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(posted).toHaveLength(2);
    expect(posted[0]!.requestId).toBeTruthy();
    expect(posted[1]!.requestId).toBe(posted[0]!.requestId);

    // A definitive rejection closes the first attempt. The next press is a new create.
    await act(async () => submitButton.click());
    expect(posted).toHaveLength(3);
    expect(posted[2]!.requestId).not.toBe(posted[1]!.requestId);
    // Intentional second creation gets a fresh requestId.
    await act(async () => preset.click());
    await waitForPreview();
    await act(async () => {
      submitButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(posted).toHaveLength(4);
    expect(posted[3]!.requestId).toBeTruthy();
    expect(posted[3]!.requestId).not.toBe(posted[2]!.requestId);
  } finally {
    if (originalScrollIntoView) {
      Object.defineProperty(Element.prototype, "scrollIntoView", originalScrollIntoView);
    } else {
      Reflect.deleteProperty(Element.prototype, "scrollIntoView");
    }
    vi.useRealTimers();
  }
});
