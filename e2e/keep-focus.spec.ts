import type { Page } from "@playwright/test";
import { assistants, expect, signIn, test } from "./fixtures.js";

// Only a real browser drops focus when a button is removed or disabled, and engines differ in how they do it.

async function addReminder(page: Page, text: string) {
  const status = await page.evaluate(async (text) => {
    const boot = (await (await fetch("/api/bootstrap")).json()) as { csrfToken: string };
    return (
      await fetch("/api/reminders", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-CSRF-Token": boot.csrfToken },
        body: JSON.stringify({ text, at: new Date(Date.now() + 86_400_000).toISOString() }),
      })
    ).status;
  }, text);
  expect(status).toBe(200);
}

test("someone at a keyboard stays with a reminder while its buttons come and go", async ({
  page,
}) => {
  await signIn(page);
  await addReminder(page, "Close the north gate");
  await page.goto("/?view=today");
  const reminder = page.locator("[data-reminder-id]", { hasText: "Close the north gate" });
  const snooze = reminder.getByRole("button", { name: "Snooze: Close the north gate" });
  await snooze.focus();
  await page.keyboard.press("Enter");
  // The buttons that replaced Snooze include the way back, which has focus.
  await expect(reminder.getByRole("button", { name: "Back" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(snooze).toBeFocused();
});

test("finishing the last reminder leaves focus near it, not at the top of the page", async ({
  page,
}) => {
  await signIn(page);
  await addReminder(page, "Close the south gate");
  await page.goto("/?view=today");
  const reminder = page.locator("[data-reminder-id]", { hasText: "Close the south gate" });
  await reminder
    .getByRole("button", { name: /^(Done|Cancel)/ })
    .last()
    .focus();
  await page.keyboard.press("Enter");
  await expect(reminder).toHaveCount(0);
  await expect
    .poll(() =>
      page.evaluate(
        () => document.activeElement !== document.body && !!document.activeElement?.closest("main"),
      ),
    )
    .toBe(true);
});

test("sending from the button with a keyboard moves to the message box, never onto Stop", async ({
  page,
}) => {
  await signIn(page);
  await assistants(page)
    .getByRole("button", { name: /Ranch Hand/ })
    .click();
  const message = page.getByRole("textbox", { name: "Message Ranch Hand" });
  await message.fill("Is the gate latched?");
  await page.getByRole("button", { name: "Send message" }).focus();
  await page.keyboard.press("Enter");
  await expect(message).toBeFocused();
});
