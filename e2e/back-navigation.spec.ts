import type { BrowserContext, Page } from "@playwright/test";
import {
  assistants,
  conversation,
  enableGroupCatalog,
  expect,
  signIn,
  tapNotification,
  test,
} from "./fixtures.js";

/**
 * On a phone one step in from home, a chat, Today, Search or a sheet over home, is one history entry, so the
 * system Back gesture and the browser's Back button take the on-screen Back's step instead of leaving the
 * app. A two-pane layout gains no entries. See src/app/history-nav.ts.
 */
const phone = { width: 390, height: 844 },
  desktop = { width: 1280, height: 800 };
const row = (page: Page, name: RegExp) => assistants(page).getByRole("button", { name });
const ranchRow = (page: Page) => row(page, /Ranch Hand/);
const leaves = async (page: Page) => {
  await page.goBack();
  expect(page.url()).toBe("about:blank");
};
/** Signs the account out from a second tab, which signs out every tab of the profile. */
async function signOutElsewhere(context: BrowserContext) {
  const other = await context.newPage();
  await other.goto("/");
  await other.getByRole("button", { name: "Account" }).click();
  await other
    .getByRole("menu", { name: "Account" })
    .getByRole("menuitem", { name: "Sign out" })
    .click();
  await other
    .getByRole("alertdialog", { name: "Sign out?" })
    .getByRole("button", { name: "Sign out" })
    .click();
  await expect(other.getByRole("button", { name: "Enter local workspace" })).toBeVisible();
  await other.close();
}
/** A fresh tab, so the entry before the app is about:blank and Back out of the app is visible. */
async function signedInTab(context: BrowserContext, path = "/") {
  const first = await context.newPage();
  await signIn(first);
  // A tab that loads while the worker is still switching on is never handed to it, so a tap there opens a new window.
  await first.waitForFunction(() => !!navigator.serviceWorker.controller);
  await first.close();
  const page = await context.newPage();
  await page.goto(path);
  return page;
}

test.describe("on a phone", () => {
  test.use({ viewport: phone, isMobile: true, hasTouch: true });

  test.describe("current search results", () => {
    test.use({ serviceWorkers: "block" });
    test("phone Back returns to the live search result before going home", async ({ page }) => {
      await page.route("**/api/bootstrap**", async (route) => {
        const response = await route.fetch();
        if (response.status() !== 200) return route.fulfill({ response });
        const boot = await response.json();
        boot.bots.find((bot: { id: string }) => bot.id === "ranch").sessionId = "live";
        await route.fulfill({ response, json: boot });
      });
      await page.route("**/api/search?**", (route) =>
        route.fulfill({
          json: {
            unavailableBots: [],
            hits: Array.from({ length: 15 }, (_, i) => ({
              botId: "ranch",
              botName: "Ranch Hand",
              sessionId: "live",
              title: "Fence work",
              messageId: i === 14 ? "seed-1" : "prior-" + i,
              snippet: i === 14 ? "The north fence is fixed." : "Fence post " + i,
            })),
          },
        }),
      );
      await signIn(page);
      await page.getByRole("button", { name: "Search & saved" }).click();
      const query = page.getByRole("searchbox", { name: "Search conversations" });
      await query.fill("fence");
      const result = page.getByRole("button", { name: /Current chat.*north fence/i });
      await result.scrollIntoViewIfNeeded();
      const scrollTop = () => page.locator(".discovery-panel").evaluate((panel) => panel.scrollTop);
      const before = await scrollTop();
      expect(before).toBeGreaterThan(0);
      await result.click();
      await expect(page.getByRole("button", { name: "Back to results" })).toBeVisible();
      await page.goBack();
      await expect(result).toBeFocused();
      await expect.poll(scrollTop).toBe(before);
      await expect(query).toHaveValue("fence");
      await page.goBack();
      await expect(assistants(page)).toBeVisible();
    });
  });

  test("household setup fits at 320px and Search tabs reflow when only text grows", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.emulateMedia({ contrast: "more", reducedMotion: "reduce" });
    await signIn(page);
    await page.getByRole("button", { name: "Choose", exact: true }).click();
    const picker = page.getByRole("dialog");
    await expect(picker.getByRole("button", { name: "Create a personal assistant" })).toBeVisible();
    await expect(picker.getByRole("button", { name: "Make it personal" })).toHaveCount(0);
    await picker.getByText("Make a shared assistant personal").click();
    const row = picker.getByRole("listitem").filter({ hasText: "Ranch Hand" });
    const action = await row.getByRole("button", { name: "Make it personal" }).boundingBox();
    const explanation = await row.getByText(/Shared with the household/).boundingBox();
    expect(action!.y).toBeGreaterThanOrEqual(explanation!.y + explanation!.height);
    expect(action!.x + action!.width).toBeLessThanOrEqual(320);
    await picker.getByRole("button", { name: "Close" }).click();

    await page.setViewportSize(phone);
    await page.getByRole("button", { name: "Search & saved" }).click();
    const nav = page.getByRole("navigation", { name: "Search, saved items and automations" });
    const rows = () =>
      nav.getByRole("button").evaluateAll((buttons) =>
        buttons.map((button) => {
          const rect = button.getBoundingClientRect();
          return {
            top: rect.top,
            bottom: rect.bottom,
            right: rect.right,
            fits: button.scrollWidth <= button.clientWidth,
          };
        }),
      );
    await expect(nav).toBeVisible();
    const normal = await rows();
    expect(normal).toHaveLength(3);
    expect(normal[0]?.top).toBe(normal[2]?.top);
    await page.evaluate(async () => {
      document.documentElement.style.fontSize = "200%";
      await document.fonts.ready;
    });
    const large = await rows();
    expect(large).toHaveLength(3);
    expect(large.every((row) => row.fits && row.right <= 390)).toBe(true);
    expect(large[0]?.bottom).toBeLessThanOrEqual(large[1]?.top ?? -Infinity);
    expect(large[1]?.bottom).toBeLessThanOrEqual(large[2]?.top ?? -Infinity);
    const automations = nav.getByRole("button", { name: "Automations" });
    await automations.click();
    await expect(automations).toHaveAttribute("aria-pressed", "true");
    await expect(page.getByRole("heading", { name: /Usage over/, level: 2 })).toBeVisible();
  });

  test("Back from a chat shows home with that chat's row focused, and a second Back leaves the app", async ({
    page,
  }) => {
    await page.goto("about:blank");
    await signIn(page);
    await ranchRow(page).click();
    await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();
    await page.goBack();
    await expect(assistants(page)).toBeVisible();
    await expect(ranchRow(page)).toBeFocused();
    await expect(page.locator("main.conversation-panel")).toHaveJSProperty("inert", true);
    await leaves(page);
  });

  test("a chat opened again after Back takes the same two steps, with no entries left over", async ({
    page,
  }) => {
    await page.goto("about:blank");
    await signIn(page);
    await ranchRow(page).click();
    await expect(page.getByRole("textbox", { name: "Message Ranch Hand" })).toBeVisible();
    const length = await page.evaluate(() => history.length);
    await page.goBack();
    await row(page, /Trail Cook/).click();
    await expect(page.getByRole("textbox", { name: "Message Trail Cook" })).toBeVisible();
    // Opening it pushed one entry over the one Back landed on, which dropped Ranch Hand's.
    expect(await page.evaluate(() => history.length)).toBe(length);
    await page.goBack();
    await expect(row(page, /Trail Cook/)).toBeFocused();
    await leaves(page);
  });

  test("the on-screen Back leaves no entry behind for the system Back to trip on", async ({
    page,
  }) => {
    await page.goto("about:blank");
    await signIn(page);
    await ranchRow(page).click();
    await page.getByRole("button", { name: "Back to assistants" }).click();
    await expect(ranchRow(page)).toBeFocused();
    await expect.poll(() => page.evaluate(() => history.state?.wbDepth)).toBe(0);
    await leaves(page);
  });

  for (const [name, open, shown] of [
    [
      "Today",
      (page: Page) => page.getByRole("button", { name: "Today" }),
      (page: Page) => page.getByRole("heading", { name: /Today/ }).first(),
    ],
    [
      "Search",
      (page: Page) => page.getByRole("button", { name: "Search & saved" }),
      (page: Page) => page.getByRole("searchbox").first(),
    ],
  ] as const) {
    test(`Back from ${name} shows home, and a second Back leaves the app`, async ({ page }) => {
      await page.goto("about:blank");
      await signIn(page);
      await open(page).click();
      await expect(shown(page)).toBeVisible();
      await page.goBack();
      await expect(assistants(page)).toBeVisible();
      await expect(page.locator("main.conversation-panel")).toHaveJSProperty("inert", true);
      await leaves(page);
    });
  }

  test("a link that names a chat lands on it, Back goes home, and a second Back leaves", async ({
    context,
  }) => {
    const page = await signedInTab(context, "/?bot=ranch&message=seed-1");
    await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();
    await page.goBack();
    await expect(assistants(page)).toBeVisible();
    await expect(ranchRow(page)).toBeFocused();
    await leaves(page);
  });

  test("a link that names Today lands on it, and Back goes home", async ({ context }) => {
    const page = await signedInTab(context, "/?view=today");
    await expect(page.getByRole("heading", { name: /Today/ }).first()).toBeVisible();
    await page.goBack();
    await expect(assistants(page)).toBeVisible();
    await leaves(page);
  });

  test("a notification tapped on the home list opens its chat in place, and Back goes home", async ({
    context,
  }) => {
    const page = await signedInTab(context);
    await expect(assistants(page)).toBeVisible();
    await tapNotification(page, "/?bot=trail");
    await expect(page.getByRole("textbox", { name: "Message Trail Cook" })).toBeVisible();
    await page.goBack();
    await expect(assistants(page)).toBeVisible();
    await expect(row(page, /Trail Cook/)).toBeFocused();
    await leaves(page);
  });

  test("a notification tapped inside a chat switches chats without another entry", async ({
    context,
  }) => {
    const page = await signedInTab(context);
    await ranchRow(page).click();
    await expect(page.getByRole("textbox", { name: "Message Ranch Hand" })).toBeVisible();
    const length = await page.evaluate(() => history.length);
    await tapNotification(page, "/?bot=trail");
    await expect(page.getByRole("textbox", { name: "Message Trail Cook" })).toBeVisible();
    expect(await page.evaluate(() => history.length)).toBe(length);
    expect(new URL(page.url()).searchParams.get("bot")).toBe("trail");
    await page.goBack();
    await expect(row(page, /Trail Cook/)).toBeFocused();
    await leaves(page);
  });

  test("after a reload inside a chat, Back still shows home rather than the chat again", async ({
    page,
  }) => {
    await page.goto("about:blank");
    await signIn(page);
    await ranchRow(page).click();
    await expect(page.getByRole("textbox", { name: "Message Ranch Hand" })).toBeVisible();
    await page.reload();
    await expect(page.getByRole("textbox", { name: "Message Ranch Hand" })).toBeVisible();
    await page.goBack();
    await expect(assistants(page)).toBeVisible();
    await expect(page.locator("main.conversation-panel")).toHaveJSProperty("inert", true);
    await leaves(page);
  });

  test("Back closes a sheet over home, then the next Back leaves", async ({ page }) => {
    await page.goto("about:blank");
    await signIn(page);
    await page.getByRole("button", { name: "Account" }).click();
    await page
      .getByRole("menu", { name: "Account" })
      .getByRole("menuitem", { name: /Usage/ })
      .click();
    await expect(page.getByRole("dialog", { name: /Usage/ })).toBeVisible();
    await page.goBack();
    await expect(page.getByRole("dialog", { name: /Usage/ })).toBeHidden();
    await expect(assistants(page)).toBeVisible();
    await leaves(page);
  });

  test("Back closes a sheet over a chat and stays in the chat, then the next Back goes home", async ({
    page,
  }) => {
    await page.goto("about:blank");
    await signIn(page);
    await ranchRow(page).click();
    await page.locator(".chat-identity").click();
    const details = page.getByRole("dialog").first();
    await expect(details).toBeVisible();
    await page.goBack();
    await expect(details).toBeHidden();
    await expect(page.getByRole("textbox", { name: "Message Ranch Hand" })).toBeVisible();
    await page.goBack();
    await expect(ranchRow(page)).toBeFocused();
    await leaves(page);
  });

  test("Back on an edited sheet asks first and keeps it open until told to discard, then the next Back leaves", async ({
    page,
  }) => {
    await page.goto("about:blank");
    await signIn(page);
    await page.getByRole("button", { name: /^New( assistant)?$/ }).click();
    const menu = page.getByRole("menu", { name: "New" });
    if (await menu.isVisible()) await menu.getByRole("menuitem", { name: "New assistant" }).click();
    const sheet = page.getByRole("dialog");
    const field = sheet.getByRole("textbox", { name: "Name" });
    await field.fill("Ridge Rider");
    await page.goBack();
    const question = sheet.getByRole("alert").filter({ hasText: "Discard your unsaved changes?" });
    await expect(question).toBeVisible();
    await sheet.getByRole("button", { name: "Keep editing" }).click();
    await expect(field).toHaveValue("Ridge Rider");
    // The question took Back's step, and Back is armed again, so it asks again rather than leaving.
    await page.goBack();
    await expect(question).toBeVisible();
    await sheet.getByRole("button", { name: "Discard changes" }).click();
    await expect(sheet).toBeHidden();
    await expect(assistants(page)).toBeVisible();
    await leaves(page);
  });

  test("a sign-out in another tab while a chat is open leaves nothing for Back to land on, so one Back leaves the app", async ({
    context,
    page,
  }) => {
    await page.goto("about:blank");
    await signIn(page);
    await ranchRow(page).click();
    await expect(page.getByRole("textbox", { name: "Message Ranch Hand" })).toBeVisible();
    await signOutElsewhere(context);
    await expect(page.getByRole("button", { name: "Enter local workspace" })).toBeVisible();
    // The chat's entry is popped and the home entry under it no longer names the chat of the account that left.
    await expect.poll(() => page.evaluate(() => history.state?.wbDepth ?? 0)).toBe(0);
    expect(new URL(page.url()).search).toBe("");
    await leaves(page);
  });

  test("a group chat form with a name and an assistant asks before Back discards it", async ({
    page,
  }) => {
    // The e2e server hosts no group coordinator, so its catalog is the one thing scripted: at the network edge.
    await enableGroupCatalog();
    await page.goto("about:blank");
    await signIn(page);
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: "New group chat" }).click();
    const sheet = page.getByRole("dialog", { name: "New group chat" });
    await sheet.getByRole("textbox", { name: "Name" }).fill("Fence crew");
    await sheet.getByRole("checkbox", { name: /Ranch Hand/ }).check();
    await page.goBack();
    const question = sheet.getByRole("alert").filter({ hasText: "Discard your unsaved changes?" });
    await expect(question).toBeVisible();
    await expect(sheet.getByRole("textbox", { name: "Name" })).toHaveValue("Fence crew");
    await expect(sheet.getByRole("checkbox", { name: /Ranch Hand/ })).toBeChecked();
    await sheet.getByRole("button", { name: "Keep editing" }).click();
    await expect(sheet.getByRole("textbox", { name: "Name" })).toHaveValue("Fence crew");
    // The question took Back's step, and Back is armed again, so it asks again rather than leaving.
    await page.goBack();
    await expect(question).toBeVisible();
    await sheet.getByRole("button", { name: "Discard changes" }).click();
    await expect(sheet).toBeHidden();
    await expect(assistants(page)).toBeVisible();
    await leaves(page);
  });

  test("Back pressed while a notification waits on the group form's question leaves the notification cancelled by Keep editing", async ({
    page,
  }) => {
    await enableGroupCatalog();
    await page.goto("about:blank");
    await signIn(page);
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: "New group chat" }).click();
    const sheet = page.getByRole("dialog", { name: "New group chat" });
    await sheet.getByRole("textbox", { name: "Name" }).fill("Fence crew");
    await tapNotification(page, "/?bot=trail");
    const question = sheet.getByRole("alert").filter({ hasText: "Discard your unsaved changes?" });
    await expect(question).toBeVisible();
    // A second close request while the question is open must not replace the notification's.
    await page.goBack();
    await sheet.getByRole("button", { name: "Keep editing" }).click();
    await sheet.getByRole("button", { name: "Cancel" }).click();
    await expect(sheet).toBeHidden();
    await expect(assistants(page)).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message Trail Cook" })).toBeHidden();
  });

  test("Back on a new group chat form with nothing entered closes it at once", async ({ page }) => {
    await enableGroupCatalog();
    await page.goto("about:blank");
    await signIn(page);
    await page.getByRole("button", { name: "New", exact: true }).click();
    await page.getByRole("menuitem", { name: "New group chat" }).click();
    const sheet = page.getByRole("dialog", { name: "New group chat" });
    await expect(sheet).toBeVisible();
    await page.goBack();
    await expect(sheet).toBeHidden();
    await expect(assistants(page)).toBeVisible();
    await leaves(page);
  });

  test("a phone widened to two panes drops its entry, so Back leaves at once, and narrowed again, Back goes home", async ({
    page,
  }) => {
    await page.goto("about:blank");
    await signIn(page);
    await ranchRow(page).click();
    await expect(page.getByRole("textbox", { name: "Message Ranch Hand" })).toBeVisible();
    await page.setViewportSize(desktop);
    await expect.poll(() => page.evaluate(() => history.state?.wbDepth ?? 0)).toBe(0);
    await expect(page.getByRole("textbox", { name: "Message Ranch Hand" })).toBeVisible();
    await page.setViewportSize(phone);
    await expect.poll(() => page.evaluate(() => history.state?.wbDepth ?? 0)).toBe(1);
    await page.goBack();
    await expect(assistants(page)).toBeVisible();
    await leaves(page);
  });
});

test.describe("on two panes", () => {
  test.use({ viewport: desktop });

  test("choosing chats adds no entries, so one Back leaves the app", async ({ page }) => {
    await page.goto("about:blank");
    await signIn(page);
    const length = await page.evaluate(() => history.length);
    await ranchRow(page).click();
    await expect(page.getByRole("textbox", { name: "Message Ranch Hand" })).toBeVisible();
    await row(page, /Trail Cook/).click();
    await expect(page.getByRole("textbox", { name: "Message Trail Cook" })).toBeVisible();
    expect(await page.evaluate(() => history.length)).toBe(length);
    await leaves(page);
  });

  test("narrowed to a phone with a chat open, Back goes home", async ({ page }) => {
    await page.goto("about:blank");
    await signIn(page);
    await ranchRow(page).click();
    await page.setViewportSize(phone);
    await expect.poll(() => page.evaluate(() => history.state?.wbDepth ?? 0)).toBe(1);
    await page.goBack();
    await expect(assistants(page)).toBeVisible();
    await leaves(page);
  });
});
