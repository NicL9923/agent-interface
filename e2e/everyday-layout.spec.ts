import type { Locator, Page } from "@playwright/test";
import { expect, signIn, test } from "./fixtures.js";
import { groupFixture, openGroup } from "./group-fixture.js";

// Layout that only real CSS can prove: wrapping, rows and places at phone widths.

test.use({ serviceWorkers: "block", viewport: { width: 320, height: 700 } });

/** How many lines an element's own words take. */
const lines = (element: Locator) =>
  element.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
  });

const largeText = (page: Page) =>
  page.addStyleTag({ content: "html { font-size: 200% !important; }" });

test("Automations never breaks its name mid-word, even at 320px with 200% text", async ({
  page,
}) => {
  await signIn(page);
  await page.goto("/?view=find&tab=automations");
  const title = page.getByRole("heading", { name: "Automations" });
  await expect(title).toBeVisible();
  await largeText(page);
  expect(await lines(title)).toBe(1);
  const tab = page.getByRole("button", { name: "Automations", exact: true });
  expect(await lines(tab)).toBe(1);
  expect(await tab.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
});

test("a phone header keeps phone margins, not the wider tablet ones", async ({ page }) => {
  await signIn(page);
  await page.goto("/?view=find&tab=automations");
  const header = page.locator("header.chat-header");
  await expect(header).toHaveCSS("padding-left", "12px");
  await expect(header).toHaveCSS("padding-right", "12px");
});

test("a phone opens an output as its own view and Back returns to the same item", async ({
  page,
}) => {
  const items = Array.from({ length: 14 }, (_, index) => ({
    id: `card-${index}`,
    kind: "file",
    botId: "ranch",
    botName: "Ranch Hand",
    messageId: "seed-1",
    createdAt: "2026-11-05T14:00:00Z",
    title: `Packing list ${index + 1}`,
    subtitle: "File",
    file: {
      id: `file-${index}`,
      name: `Packing list ${index + 1}`,
      mime: "application/zip",
      size: 1200,
    },
  }));
  await page.route("**/api/deliverables*", (route) => route.fulfill({ json: { items } }));
  await signIn(page);
  await page.goto("/?view=outputs");
  const item = page.getByRole("button", { name: /Packing list 12/ });
  await item.scrollIntoViewIfNeeded();
  const place = () => item.evaluate((node) => Math.round(node.getBoundingClientRect().top));
  const before = await place();
  await item.click();
  await expect(page.getByRole("heading", { name: "Packing list 12" }).first()).toBeFocused();
  await expect(item).toBeHidden();
  await page.getByRole("button", { name: "Back to list" }).click();
  await expect(item).toBeFocused();
  expect(await place()).toBe(before);
});

test("a button's icon sits beside its label", async ({ page }) => {
  await signIn(page);
  await page.goto("/?view=today");
  const button = page.getByRole("button", { name: "Refresh" });
  await expect(button).toBeVisible();
  const beside = await button.evaluate((node) => {
    const icon = node.querySelector(".icon")!.getBoundingClientRect();
    const middle = icon.top + icon.height / 2;
    const box = node.getBoundingClientRect();
    return Math.abs(middle - (box.top + box.height / 2)) < 2 && box.height < 60;
  });
  expect(beside).toBe(true);
});

test("a group message's actions stay on one row and its table formats in one menu", async ({
  page,
}) => {
  await groupFixture(page);
  await signIn(page);
  await openGroup(page);
  const message = page.locator('article[data-event-id="gx-r1"]');
  const actions = message.getByRole("group", { name: "Message actions" });
  const tops = await actions
    .getByRole("button")
    .evaluateAll((buttons) =>
      buttons.map((button) => Math.round(button.getBoundingClientRect().top)),
    );
  expect(tops.length).toBeGreaterThan(2);
  expect(new Set(tops).size).toBe(1);
  const csv = message.getByRole("button", { name: "Copy as CSV" });
  await expect(csv).toBeHidden();
  await message.getByText("Copy table", { exact: true }).click();
  await expect(csv).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(csv).toBeHidden();
});

test("a sheet closes from the start of its header", async ({ page }) => {
  // Measured at rest, not partway through the sheet's entrance.
  await page.emulateMedia({ reducedMotion: "reduce" });
  await signIn(page);
  await page.goto("/?bot=ranch");
  await page.locator(".chat-identity").click();
  await page.getByRole("button", { name: /^Outputs/ }).click();
  const sheet = page.getByRole("dialog", { name: /^Outputs/ });
  const close = sheet.getByRole("button", { name: "Close outputs" });
  const [mark, title] = [
    await close.boundingBox(),
    await sheet.getByRole("heading", { name: /^Outputs/ }).boundingBox(),
  ];
  expect(mark!.x + mark!.width).toBeLessThanOrEqual(title!.x);
  expect(Math.round(mark!.width)).toBeGreaterThanOrEqual(44);
});

for (const [width, scale, rows] of [
  [320, 1, 2],
  [390, 1, 2],
  [1280, 1, 2],
  [320, 2, 4],
] as const) {
  test(`home links line up in even rows at ${width}px and ${scale * 100}% text`, async ({
    page,
  }, info) => {
    await page.setViewportSize({ width, height: 800 });
    await signIn(page);
    await page.addStyleTag({ content: `html { font-size: ${scale * 100}% !important; }` });
    const links = page.locator(".home-links button");
    await expect(links).toHaveText(["Today", "Outputs", "Lists", "Automations"]);
    const boxes = await links.evaluateAll((buttons) =>
      buttons.map((button) => {
        const { top, width: wide } = button.getBoundingClientRect();
        return {
          top: Math.round(top),
          width: Math.round(wide),
          cut: button.scrollWidth > button.clientWidth,
        };
      }),
    );
    expect(new Set(boxes.map((box) => box.top)).size).toBe(rows);
    expect(
      Math.max(...boxes.map((b) => b.width)) - Math.min(...boxes.map((b) => b.width)),
    ).toBeLessThan(2);
    expect(boxes.some((box) => box.cut)).toBe(false);
    await page.screenshot({ path: info.outputPath("home-links.png") });
  });
}

test("the full reminder time remains readable with 200% text on a narrow phone", async ({
  page,
}, info) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await signIn(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/?view=today");
  await largeText(page);
  await page.getByRole("button", { name: "New reminder" }).click();
  await page.getByLabel("Remind about").fill("Check the gate");
  const when = page.locator('input[type="datetime-local"]');
  await when.fill("2030-01-02T17:45");
  await when.blur();
  const preview = page.getByText(/Selected time/);
  await expect(preview).toContainText(/(5|17):45/);
  await expect(preview).toContainText(/Jan|1\/2/);
  await preview.scrollIntoViewIfNeeded();
  expect(await preview.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath("reminder.png") });
});
