import type { Page } from "@playwright/test";
import type { Message } from "../src/shared/types.js";
import { conversationFixture } from "../tests/helpers/runtime-fixtures.js";
import { conversation, expect, signIn, test } from "./fixtures.js";

/**
 * Finished turns off screen are not laid out, so they stand at a guessed height until they have been once
 * (src/app/render-turns.ts). The guess is far from a long reply's height, so anything that measures or moves
 * the transcript must still land where it would if every turn were laid out.
 */
test.use({ serviceWorkers: "block", viewport: { width: 390, height: 844 } });

const TURNS = 30;
const PAGE = 10;
const words = "The gate latch holds, the tank float is level and the feed bags are counted. ";
const history: Message[] = Array.from({ length: TURNS }, (_, turn) => [
  { id: `u${turn}`, role: "user" as const, text: `Question ${turn}: how are the fences?` },
  {
    id: `a${turn}`,
    role: "assistant" as const,
    // Uneven lengths, from a line to several screens, so no one guess fits.
    text: Array.from({ length: 1 + ((turn * 7) % 9) * 3 }, () => words.repeat(2)).join("\n\n"),
  },
]).flat();

/** Answers the chat's reads from the long history, a page of turns at a time as the server does. */
async function serveLongChat(page: Page) {
  await page.route("**/api/bots/ranch/conversation*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    const before = query.get("before");
    const end = before ? history.findIndex((message) => message.id === before) : history.length;
    const start = query.get("start");
    const from = start
      ? history.findIndex((message) => message.id === start)
      : Math.max(0, end - PAGE * 2);
    // The paging fields are the response's, beside the conversation a runtime reports.
    return route.fulfill({
      json: {
        ...conversationFixture({ botId: "ranch", messages: history.slice(from, end) }),
        earlier: from / 2,
        earlierFiles: 0,
        ...(before ? { before } : {}),
      },
    });
  });
}

/** How far below the top of the transcript a message starts. */
const offset = (page: Page, id: string) =>
  conversation(page)
    .locator(`[data-message-id="${id}"]`)
    .evaluate(
      (message) =>
        message.getBoundingClientRect().top -
        message.closest(".transcript")!.getBoundingClientRect().top,
    );

test.beforeEach(async ({ page }) => {
  // Leaving home with its read still out is an uncaught error to WebKit.
  const home = page.waitForEvent("requestfinished", (request) =>
    request.url().includes("/api/today?pending=1"),
  );
  await signIn(page);
  await home;
  await serveLongChat(page);
});

test("a finished turn far off screen is skipped, and the latest one never is", async ({ page }) => {
  await page.goto("/?bot=ranch");
  const turns = conversation(page).locator(".conversation-turn");
  await expect(turns).toHaveCount(PAGE);
  const shown = (turn: number) =>
    turns
      .nth(turn)
      .locator("article")
      .first()
      .evaluate((article) => article.checkVisibility({ contentVisibilityAuto: true }));
  await expect.poll(() => shown(0)).toBe(false);
  expect(await shown(PAGE - 1)).toBe(true);
});

test("a link to an old message lands on it", async ({ page }) => {
  await page.goto("/?bot=ranch&message=u2");
  await expect(conversation(page).locator('[data-message-id="u2"]')).toBeInViewport();
  await page.waitForTimeout(800);
  expect(await offset(page, "u2")).toBeGreaterThanOrEqual(0);
  expect(await offset(page, "u2")).toBeLessThanOrEqual(200);
});

test("find lands on a match in a skipped turn", async ({ page }) => {
  await page.goto("/?bot=ranch");
  await expect(conversation(page).locator(".conversation-turn")).toHaveCount(PAGE);
  await page.keyboard.press("ControlOrMeta+f");
  await page.getByRole("searchbox", { name: "Find in chat" }).fill(`Question ${TURNS - 8}:`);
  const id = `u${TURNS - 8}`;
  await expect(conversation(page).locator(`[data-message-id="${id}"]`)).toBeInViewport();
  await page.waitForTimeout(800);
  expect(await offset(page, id)).toBeGreaterThanOrEqual(0);
  expect(await offset(page, id)).toBeLessThanOrEqual(400);
});

test("scrolling up through earlier pages moves the chat only as far as the reader did", async ({
  page,
}) => {
  // Keep every wheel step and page boundary even on a slow compositor.
  test.slow();
  await page.goto("/?bot=ranch");
  const transcript = conversation(page);
  await expect(transcript.locator(".conversation-turn")).toHaveCount(PAGE);
  // Each step measures the first rendered message in the lower half, scrolls, and measures it again.
  const step = () =>
    transcript.evaluate(async (view) => {
      const frames = (count: number) =>
        new Promise<void>((done) => {
          const next = () => (count-- ? requestAnimationFrame(next) : done());
          next();
        });
      // From a task, as a reader's scroll is, so it is measured before the next layout.
      await new Promise((done) => setTimeout(done, 0));
      const middle = view.getBoundingClientRect().top + view.clientHeight / 2;
      const reference = [...view.querySelectorAll<HTMLElement>("article[data-message-id]")].find(
        (article) =>
          article.checkVisibility({ contentVisibilityAuto: true }) &&
          article.getBoundingClientRect().bottom > middle,
      )!;
      const before = reference.getBoundingClientRect().top;
      const loadedBefore = view.querySelectorAll(".conversation-turn").length;
      const distance = Math.min(500, view.scrollTop);
      view.scrollTop -= distance;
      // Let the scroll event and the next layout run. Pagination may be forcing all
      // turns visible for measurement, in which case wait for normal layout again.
      await frames(2);
      while (view.hasAttribute("data-render-turns")) await frames(1);
      if (view.querySelectorAll(".conversation-turn").length !== loadedBefore) await frames(2);
      return {
        drift: reference.getBoundingClientRect().top - before - distance,
        top: view.scrollTop,
        loaded: view.querySelectorAll(".conversation-turn").length,
      };
    });
  // A reader's wheel ends following, as scrolling up does.
  await transcript.dispatchEvent("wheel", { deltaY: -1 });
  const drifts: number[] = [];
  let reachedStart = false;
  for (let count = 0; count < 200; count++) {
    const { drift, top, loaded } = await step();
    drifts.push(Math.round(drift));
    if (top === 0 && loaded === TURNS) {
      reachedStart = true;
      break;
    }
  }
  await expect(transcript.locator(".conversation-turn")).toHaveCount(TURNS);
  expect(reachedStart).toBe(true);
  expect(drifts.filter((drift) => Math.abs(drift) > 2)).toEqual([]);
});

test("earlier turns arriving at the top leave the reader on the same message", async ({ page }) => {
  await page.goto("/?bot=ranch");
  const transcript = conversation(page);
  await expect(transcript.locator(".conversation-turn")).toHaveCount(PAGE);
  await transcript.dispatchEvent("wheel", { deltaY: -1 });
  // Read in the same task as the move, before the earlier page can arrive.
  const first = `u${TURNS - PAGE}`;
  const before = await transcript.evaluate((view, id) => {
    view.scrollTop = 40;
    const message = view.querySelector(`[data-message-id="${id}"]`)!;
    return message.getBoundingClientRect().top - view.getBoundingClientRect().top;
  }, first);
  await expect(transcript.locator(".conversation-turn")).toHaveCount(PAGE * 2);
  await page.waitForTimeout(800);
  expect(Math.abs((await offset(page, first)) - before)).toBeLessThanOrEqual(2);
});
