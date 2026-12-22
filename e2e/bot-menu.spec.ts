import { assistants, expect, signIn, test } from "./fixtures.js";

// The menu code loads on first need. Routes need the worker blocked (see fixtures.ts).
test.use({ serviceWorkers: "block" });

test("the first right click and menu key open the assistant menu, even before its code arrives", async ({
  page,
}) => {
  let arrive!: () => void;
  const held = new Promise<void>((resolve) => (arrive = resolve));
  await page.route("**/assets/BotMenuPopup-*.js", async (route) => {
    await held;
    await route.continue();
  });
  await signIn(page);
  const row = assistants(page).locator(".bot-item").first();
  const box = (await row.boundingBox())!;
  const at = { x: Math.round(box.x + 60), y: Math.round(box.y + 20) };
  await page.mouse.click(at.x, at.y, { button: "right" });
  const menu = page.locator(".bot-menu").first();
  await expect(menu).toHaveCount(0);
  arrive();
  await expect(menu).toBeVisible();
  // Its corner is at the pointer, as with a menu that was ready for the click.
  const opened = (await menu.boundingBox())!;
  expect(Math.abs(opened.x - at.x)).toBeLessThanOrEqual(8);
  expect(Math.abs(opened.y - at.y)).toBeLessThanOrEqual(8);

  // A right click on the page behind never brings up the browser's own menu.
  await page.evaluate(() =>
    document.addEventListener("contextmenu", (event) => {
      document.body.dataset.ownMenu = String(!event.defaultPrevented);
    }),
  );
  await page.mouse.click(700, 500, { button: "right" });
  await expect(page.locator("body")).toHaveAttribute("data-own-menu", "false");
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  await row.focus();
  await page.keyboard.press("Shift+F10");
  await expect(menu).toBeVisible();
  const keyed = (await menu.boundingBox())!;
  expect(keyed.y).toBeGreaterThanOrEqual(box.y);
  await page.keyboard.press("ArrowDown");
  await expect(menu.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(row).toBeFocused();
});

test.describe("on a touch screen", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test("a long press opens the menu without opening the chat, and it stays open after the lift", async ({
    page,
    browserName,
  }) => {
    test.skip(browserName !== "chromium", "Only Chromium can hold a finger down from a test.");
    await signIn(page);
    const row = assistants(page).locator(".bot-item").first();
    const box = (await row.boundingBox())!;
    const finger = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const session = await page.context().newCDPSession(page);
    const menu = page.locator(".bot-menu").first();
    const longPress = async () => {
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [finger] });
      await expect(menu).toBeVisible();
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      // Give a late click a turn to land before looking.
      await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(resolve)));
      await expect(menu).toBeVisible();
    };
    await longPress();
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    // Home is still the screen in front, so the lift did not also open the chat.
    await expect(assistants(page)).toBeVisible();
    await expect(page.getByRole("region", { name: "Conversation" })).toBeHidden();

    await longPress();
    await menu.getByRole("menuitem", { name: "Assistant settings" }).tap();
    await expect(page.getByRole("dialog")).toBeVisible();
  });
});
