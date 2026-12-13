import type { Page } from "@playwright/test";
import { assistants, conversation, expect, signIn, test } from "./fixtures.js";

// On a phone the message box floats over the end of the transcript, and in a short view, such as one the keyboard
// shortened, it can cover most of it. The Quote button and Find in chat float over the transcript too and must stay
// above the box where they meet it. Each test first makes the two overlap, so it cannot pass by keeping them apart.

/** The topmost element where the overlay and the message box overlap, and whether that is the overlay. */
const overlayOnTop = (page: Page, overlay: string) =>
  page.evaluate((overlay) => {
    const a = document.querySelector(overlay)!.getBoundingClientRect();
    const b = document.querySelector(".composer")!.getBoundingClientRect();
    const left = Math.max(a.left, b.left),
      right = Math.min(a.right, b.right),
      top = Math.max(a.top, b.top),
      bottom = Math.min(a.bottom, b.bottom);
    if (right <= left || bottom <= top) return { overlap: false, onTop: false };
    const hit = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    return { overlap: true, onTop: !!hit?.closest(overlay) };
  }, overlay);

test.describe("with a finger on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });

  test("the Quote button below a selection stays above the message box", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await signIn(page);
    await assistants(page)
      .getByRole("button", { name: /Ranch Hand/ })
      .click();
    // A reply long enough to scroll, so its first line can sit just above the box.
    const words = "The north fence runs past the creek and up the ridge to the far gate.";
    await page.getByRole("textbox", { name: "Message Ranch Hand" }).fill(words.repeat(12));
    await page.getByRole("button", { name: "Send message" }).click();
    const reply = conversation(page).locator(".message-assistant .message-markdown p").last();
    await expect(reply).toContainText("Howdy, partner.");
    // Touch puts the button 8 px below the selection, so a line 20 px above the box puts the button over it.
    await reply.evaluate((paragraph) => {
      const range = document.createRange();
      range.setStart(paragraph.firstChild!, 0);
      range.setEnd(paragraph.firstChild!, "Howdy, partner.".length);
      const box = document.querySelector(".composer")!.getBoundingClientRect();
      paragraph.closest(".transcript")!.scrollTop -=
        box.top - 20 - range.getBoundingClientRect().bottom;
      document.getSelection()!.removeAllRanges();
      document.getSelection()!.addRange(range);
    });
    await expect(page.locator(".quote-selection")).toBeVisible();
    expect(await overlayOnTop(page, ".quote-selection")).toEqual({ overlap: true, onTop: true });
  });
});

test.describe("in a short phone view", () => {
  test.use({ viewport: { width: 390, height: 180 } });

  test("Find in chat stays above the message box", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await signIn(page);
    await assistants(page)
      .getByRole("button", { name: /Ranch Hand/ })
      .click();
    await page.getByText("Morning. The north fence is fixed.").waitFor();
    await page.getByRole("textbox", { name: "Message Ranch Hand" }).focus();
    await page.keyboard.press("ControlOrMeta+f");
    await expect(page.getByRole("searchbox", { name: "Find in chat" })).toBeVisible();
    expect(await overlayOnTop(page, ".find-bar")).toEqual({ overlap: true, onTop: true });
  });
});

test.describe("Approval in a narrow chat", () => {
  test.use({ serviceWorkers: "block" });
  test("advanced chat keeps a long identity clear of the model picker at double text size", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 720 });
    const name = "Ranch Hand for the north and south pastures";
    await page.route(/\/api\/bootstrap(\?|$)/, async (route) => {
      const headers = { ...route.request().headers() };
      delete headers["if-none-match"];
      const response = await route.fetch({ headers });
      const body = await response.json();
      if (!body.bots) return route.fulfill({ response });
      body.preferences.presentation = "advanced";
      Object.assign(
        body.bots.find((bot: { id: string }) => bot.id === "ranch"),
        { name, shared: false, ownerId: body.user.id },
      );
      await route.fulfill({ json: body });
    });
    await signIn(page);
    await assistants(page)
      .getByRole("button", { name: /Ranch Hand for the north/ })
      .click();
    await page.addStyleTag({ content: "html {font-size:200% !important}" });
    const header = page.locator(".chat-header");
    const details = header.locator(".chat-identity");
    await expect(details).toHaveAccessibleName(
      /Ranch Hand for the north and south pastures.*Only you/,
    );
    // The lazy fallback has the same styling and is replaced when the picker loads.
    const chip = header.getByRole("button", { name: /^Model: / });
    await expect(chip).toBeVisible();
    await expect(header.locator(".chat-audience")).toBeInViewport();
    const audience = await header.locator(".chat-audience").evaluate((label) => {
      const { width, right } = label.getBoundingClientRect();
      return { width, right };
    });
    expect(audience.width).toBeGreaterThan(40);
    expect(audience.right).toBeLessThanOrEqual(
      await chip.evaluate((button) => button.getBoundingClientRect().left),
    );
    expect(await header.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await details.click();
    await expect(page.getByRole("dialog").first()).toBeVisible();
  });

  test("a phone keeps the audience visible and Enter in an approval note never makes a decision", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 320, height: 680 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const decisions: unknown[] = [];
    await page.route(/\/api\/bots\/ranch\/conversation(\?|$)/, async (route) => {
      // After the decision the normal fixture has no pending confirmation.
      if (decisions.length) return route.continue();
      const headers = { ...route.request().headers() };
      delete headers["if-none-match"];
      const body = await (await route.fetch({ headers })).json();
      await route.fulfill({
        json: {
          ...body,
          confirmations: decisions.length
            ? []
            : [
                {
                  id: "invoice",
                  botId: "ranch",
                  botName: "Ranch Hand",
                  kind: "send_email",
                  title: "Send invoice",
                  summary: "Invoice 12",
                  target: "store@example.test",
                  fields: [],
                  status: "pending",
                  createdAt: "2026-10-01T12:00:00Z",
                  decidedAt: null,
                  decidedBy: null,
                  decisionNote: null,
                },
              ],
        },
      });
    });
    await page.route("**/api/bots/ranch/confirmations/invoice", async (route) => {
      decisions.push(route.request().postDataJSON());
      await route.fulfill({ json: { ok: true } });
    });
    await signIn(page);
    await assistants(page)
      .getByRole("button", { name: /Ranch Hand/ })
      .click();
    const identity = page.locator(".chat-identity");
    await expect(identity).toHaveAccessibleName(/Ranch Hand.*Household/);
    await expect(identity.locator(".chat-audience")).toBeInViewport();
    const note = page.getByRole("textbox", { name: /Note to Ranch Hand/ });
    await note.fill("Wait.");
    await note.press("Enter");
    await note.pressSequentially("Wrong date.");
    await expect(note).toHaveValue("Wait.\nWrong date.");
    expect(decisions).toEqual([]);
    await page.getByRole("button", { name: "Decline", exact: true }).click();
    await expect(note).toHaveCount(0);
    await page.unrouteAll({ behavior: "wait" });
    await expect
      .poll(() => decisions)
      .toEqual([{ decision: "declined", note: "Wait.\nWrong date." }]);
  });
});
