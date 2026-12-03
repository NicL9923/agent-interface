// @vitest-environment jsdom
import { act, createElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { mountRoot, type Mount } from "./ui-harness";
import { WorkTape } from "../src/app/WorkTape";
import type { ToolCall } from "../src/shared/types";

let mount: Mount;

beforeEach(() => {
  mount = mountRoot();
});

it("lists the running turn's tools with their outcomes for screen readers", async () => {
  const calls: ToolCall[] = [
    { id: "a", name: "web_search", status: "completed" },
    { id: "b", name: "terminal", status: "failed" },
    { id: "c", name: "browser_navigate", status: "running" },
  ];
  await mount.render(createElement(WorkTape, { calls }));
  const tape = mount.container.querySelector("ol.work-tape")!;
  expect(tape.getAttribute("aria-label")).toBe("3 steps so far");
  expect(
    [...tape.querySelectorAll("li")].map((item) => [item.className, item.textContent]),
  ).toEqual([
    ["work-tape-step is-completed", "web_search, done"],
    ["work-tape-step is-failed", "terminal, failed"],
    ["work-tape-step is-running", "browser_navigate, running"],
  ]);
  await mount.render(createElement(WorkTape, { calls: [] }));
  expect(mount.container.querySelector(".work-tape")).toBeNull();
});

it("renders interactive step buttons that notify onSelect and folds steps past 12", async () => {
  const onSelect = vi.fn();
  const calls: ToolCall[] = Array.from({ length: 14 }, (_, i) => ({
    id: `call-${i + 1}`,
    name: i === 13 ? "terminal" : "web_search",
    status: i === 13 ? "running" : "completed",
  }));
  await mount.render(createElement(WorkTape, { calls, onSelect }));
  expect(mount.container.querySelector(".work-tape-more")?.textContent).toBe("+2");
  const buttons = [
    ...mount.container.querySelectorAll<HTMLButtonElement>("button.work-tape-button"),
  ];
  expect(buttons).toHaveLength(12);
  expect(buttons.at(-1)?.getAttribute("aria-label")).toBe("terminal, running");
  await act(async () => buttons.at(-1)!.click());
  expect(onSelect).toHaveBeenCalledWith("call-14");
});
