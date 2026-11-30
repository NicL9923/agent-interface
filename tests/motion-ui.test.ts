// @vitest-environment jsdom
import { createElement } from "react";
import { beforeEach, expect, it } from "vitest";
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
