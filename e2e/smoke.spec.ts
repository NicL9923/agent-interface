import type { Page } from "@playwright/test";
import {
  assistants,
  conversation,
  deployNextRelease,
  expect,
  releaseChat,
  signIn,
  slowAdmission,
  tapNotification,
  test,
} from "./fixtures.js";

test("a member opens an assistant, sends a message, and the reply arrives without a reload", async ({
  page,
}) => {
  await signIn(page);
  await expect(assistants(page).getByRole("button", { name: /Trail Cook/ })).toBeVisible();
  await assistants(page)
    .getByRole("button", { name: /Ranch Hand/ })
    .click();
  await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();

  // A marker on the window proves the page was never reloaded: the reply must come over the event stream.
  await page.evaluate(() => {
    (window as unknown as { sameDocument: boolean }).sameDocument = true;
  });
  await page.getByRole("textbox", { name: "Message Ranch Hand" }).fill("Is the gate latched?");
  await page.getByRole("button", { name: "Send message" }).click();

  await expect(
    conversation(page).getByText("Howdy, partner. You said: Is the gate latched?", { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument),
  ).toBe(true);
});

test("the app opens offline from the service worker, then recovers when the network returns", async ({
  context,
  page,
  allowConsoleError,
}) => {
  // Chromium logs each request it refuses while the network is off. Nothing else is excused.
  allowConsoleError.push(/ERR_INTERNET_DISCONNECTED/, /WebKit encountered an internal error/); // WebKit reports intentionally offline requests with this network error.
  await signIn(page);
  await assistants(page)
    .getByRole("button", { name: /Ranch Hand/ })
    .click();
  await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();

  // The first visit has no worker. The worker claims the page once it installs, and a reload under its control
  // fetches whatever this screen lazily needs through it, which is what an offline reopen relies on.
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.reload();
  await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();

  await page
    .getByRole("heading", { name: /Ranch Hand/ })
    .getByRole("button")
    .click();
  await page.getByText("Keep offline", { exact: true }).click();
  await page.getByRole("button", { name: "Keep this chat offline" }).click();
  await expect(page.getByRole("button", { name: "Remove offline copy" })).toBeVisible();
  await page.getByRole("button", { name: "Close details" }).click();

  // Losing the network mid-session keeps what is on screen and says so.
  await context.setOffline(true);
  await expect(page.getByRole("heading", { name: "You're offline" })).toBeVisible();
  await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();

  // A cold open offline still opens the shell from the worker's cache and explains itself, rather than
  // handing over the browser's error page.
  await page.reload();
  await expect(page.getByText("Can't reach the app right now")).toBeVisible();

  await page.getByText("Offline copies", { exact: true }).click();
  await expect(page.getByText("Morning. The north fence is fixed.")).toBeVisible();
  await page.getByRole("button", { name: "Remove offline copy" }).click();
  await expect(page.getByText("Morning. The north fence is fixed.")).toHaveCount(0);

  await context.setOffline(false);
  await expect(assistants(page).getByRole("button", { name: /Ranch Hand/ })).toBeVisible();
});

test("the sign-out question opens above Settings and holds focus", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Account" }).click();
  await page
    .getByRole("menu", { name: "Account" })
    .getByRole("menuitem", { name: "Sign out" })
    .click();
  const question = page.getByRole("alertdialog", { name: "Sign out?" });
  await expect(question).toBeVisible();
  // The top layer stacks dialogs in the order they opened, so the point where the question is drawn
  // belongs to the question only if it opened after the sheet that holds it.
  const onTop = await question.evaluate((dialog) => {
    const box = dialog.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    return { hit: !!hit && dialog.contains(hit), focused: dialog.contains(document.activeElement) };
  });
  expect(onTop).toEqual({ hit: true, focused: true });
  // Declining returns to Settings, whose Sign out row is focused again.
  await question.getByRole("button", { name: "Stay signed in" }).click();
  await expect(question).toBeHidden();
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toBeFocused();
});

test("a member opens Usage from the profile menu", async ({ page }) => {
  await signIn(page);
  await page.getByRole("button", { name: "Account" }).click();
  const menu = page.getByRole("menu", { name: "Account" });
  await menu.getByRole("menuitem", { name: /Usage/ }).click();
  const dialog = page.getByRole("dialog", { name: "Usage" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Usage" })).toBeVisible();
});

test.describe("a chat link without a controlling worker", () => {
  test.use({ serviceWorkers: "block" });
  test("a link to a chat shows sign-in when signed out, then reads the chat beside bootstrap once signed in", async ({
    page,
  }) => {
    // Signed out, the link costs one refused bootstrap (which the fixture excuses) and nothing else.
    await page.goto("/?bot=ranch");
    await page.getByRole("button", { name: "Enter local workspace" }).click();
    await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();

    // Signed in, bootstrap is held until the chat's read has started, which proves the read does not wait for it.
    let chatRead!: () => void;
    const chatStarted = new Promise<boolean>((resolve) => {
      chatRead = () => resolve(true);
    });
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/bots/ranch/conversation") chatRead();
    });
    const heldUntil: boolean[] = [];
    await page.route("**/api/bootstrap?*", async (route) => {
      heldUntil.push(
        await Promise.race([
          chatStarted,
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2_000)),
        ]),
      );
      await route.continue();
    });
    await page.goto("/?bot=ranch");
    await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();
    expect(heldUntil[0]).toBe(true);
  });
});

test("a sign-out or sign-in in one tab changes the account every other tab shows, without a reload", async ({
  context,
  page,
  browserName,
}) => {
  await signIn(page);
  await expect(assistants(page).getByRole("button", { name: /Ranch Hand/ })).toBeVisible();
  const other = await context.newPage();
  await other.goto("/");
  await expect(assistants(other).getByRole("button", { name: /Ranch Hand/ })).toBeVisible();
  await page.evaluate(() => {
    (window as unknown as { sameDocument: boolean }).sameDocument = true;
  });

  if (browserName !== "webkit") await other.bringToFront();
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
  if (browserName === "webkit") await page.bringToFront();
  await expect(page.getByRole("button", { name: "Enter local workspace" })).toBeVisible();
  await expect(page.getByText("Ranch Hand")).toHaveCount(0);

  if (browserName === "webkit") await other.bringToFront();
  await other.getByLabel("Sign in as").selectOption("two");
  await other.getByRole("button", { name: "Enter local workspace" }).click();
  if (browserName === "webkit") await page.bringToFront();
  await expect(assistants(page).getByRole("button", { name: /Ranch Hand/ })).toBeVisible();
  await page.getByRole("button", { name: "Account" }).click();
  await expect(page.getByRole("menu", { name: "Account" })).toContainText("two@localhost.invalid");
  expect(
    await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument),
  ).toBe(true);
});

test.describe("after a deploy retires a lazy screen's file", () => {
  // The worker would answer from its own cache, so the browser asks the server, which no longer has the file.
  test.use({ serviceWorkers: "block" });

  test("the screen offers Reload and leaves the page alone until the person takes it", async ({
    page,
    allowConsoleError,
    browserName,
  }) => {
    // Chromium logs the refused file, and React the screen error the prompt handles. Nothing else is excused.
    allowConsoleError.push(
      /status of 404/,
      /dynamically imported module/,
      /Importing a module script failed/,
    );
    await signIn(page);
    // The page asks for a name this build never had, as a page from the previous release would, and the real server answers.
    const retired = /\/assets\/UsagePanel-[^/]+\.js$/;
    await page.route(retired, (route) =>
      route.fulfill({ status: 404, headers: { "cache-control": "no-store" } }),
    );
    let loads = 0;
    page.on("load", () => {
      loads++;
    });
    const openUsage = async () => {
      await page.getByRole("button", { name: "Account" }).click();
      await page
        .getByRole("menu", { name: "Account" })
        .getByRole("menuitem", { name: /Usage/ })
        .click();
    };

    await openUsage();
    const prompt = page.getByRole("alert").filter({ hasText: "This screen could not load." });
    await expect(prompt).toBeVisible();
    await expect(prompt).toContainText("The app may have been updated");
    // Nothing reloaded under the person: the rest of the app is still the page they had.
    expect(loads).toBe(0);
    await expect(assistants(page)).toBeVisible();

    // Reload asks the server for the app again, and the screen opens from what it has now.
    await page.unroute(retired);
    if (browserName === "webkit")
      await page.route(/\/assets\/index-[^/]+\.js$/, async (route) => {
        // A real new release names a new chunk. Safari remembers a failed module URL across reloads.
        const response = await route.fetch();
        const body = (await response.text()).replace(
          /UsagePanel-([\w-]+)\.js/g,
          "UsagePanel-$1.js?new-release",
        );
        await route.fulfill({ response, body });
      });
    await prompt.getByRole("button", { name: "Reload" }).click();
    await expect.poll(() => loads).toBe(1);
    await openUsage();
    await expect(page.getByRole("dialog", { name: "Usage" })).toBeVisible();
  });
});

// The worker opens the shell from its cache, then checks the server's. After a deploy a person sees the
// old shell at most once: from the next load on, the old worker opens the network's shell, as it would
// with no cached copy, until the new release takes over.
const releaseMark = (page: Page) => page.locator('meta[name="release"]');
// The releases' caches. The worker also keeps which account may see notifications, in a cache every release keeps.
const releaseCaches = (page: Page) =>
  page.evaluate(async () =>
    (await globalThis.caches.keys()).filter((key) => key.startsWith("agent-interface-")),
  );
const shellNoted = (page: Page) =>
  page.evaluate(async () => {
    for (const key of await caches.keys())
      if (await (await caches.open(key)).match("/.shell-outdated")) return key;
    return null;
  });

test("after a deploy, the next load opens the new shell, and the new release is offered until it is taken", async ({
  page,
}) => {
  await signIn(page);
  await assistants(page)
    .getByRole("button", { name: /Ranch Hand/ })
    .click();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const caches = () => releaseCaches(page);
  const [current] = await caches();
  expect(current).toMatch(/^agent-interface-[0-9a-f]{16}$/);

  await deployNextRelease();
  // This load opens the cached shell, and the check behind it finds the new one.
  await page.reload();
  await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();
  await expect(releaseMark(page)).toHaveCount(0);
  await expect.poll(() => shellNoted(page)).toBe(current);
  // The update check it ran installed the release, which waits for the person, as on main.
  await expect(page.getByRole("status").filter({ hasText: "Update available" })).toBeVisible();

  await page.reload();
  await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();
  await expect(releaseMark(page)).toHaveCount(1);
  await expect(page.getByRole("status").filter({ hasText: "Update available" })).toBeVisible();

  // Taking it moves to the new worker, whose cache starts with no note. The page reloads meanwhile.
  await page.getByRole("button", { name: "Refresh" }).click();
  if (!current) throw new Error("Expected an active release cache.");
  await expect
    .poll(() => caches().catch(() => null))
    .toEqual([current.replace("agent-interface-", "agent-interface-next-")]);
  await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Update available" })).toHaveCount(0);
  expect(await shellNoted(page)).toBeNull();
});

test("a new release whose worker cannot install still reaches the person on their next load", async ({
  page,
}) => {
  await signIn(page);
  await assistants(page)
    .getByRole("button", { name: /Ranch Hand/ })
    .click();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const [current] = await releaseCaches(page);

  await deployNextRelease({ installs: false });
  await page.reload();
  await expect.poll(() => shellNoted(page)).toBe(current);
  await page.reload();
  await expect(releaseMark(page)).toHaveCount(1);
  await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();
  // The old worker still serves, and nothing offers a release that never installed.
  expect(await releaseCaches(page)).toEqual([current]);
  await expect(page.getByRole("status").filter({ hasText: "Update available" })).toHaveCount(0);
});

test("the assistant shows it is thinking from the moment a message is sent, in the one row its reply's work keeps", async ({
  page,
}) => {
  await slowAdmission(800);
  await signIn(page);
  await assistants(page)
    .getByRole("button", { name: /Trail Cook/ })
    .click();
  await page.getByRole("textbox", { name: "Message Trail Cook" }).fill("Echo: howdy partner");
  // Every activity row node the page inserts, the status line's words each time they change, and whether the row
  // showed while the message still read as sending, before the server answered.
  await page.evaluate(() => {
    const marks = { rows: 0, said: [] as string[], whileSending: false };
    (window as unknown as { marks: typeof marks }).marks = marks;
    new MutationObserver((records) => {
      for (const record of records)
        for (const node of record.addedNodes)
          if (node instanceof HTMLElement && node.matches(".conversation-activity")) marks.rows++;
      const said = document.querySelector(
        '.conversation-activity [role="status"] .activity-shimmer',
      )?.firstChild?.textContent;
      if (said && marks.said.at(-1) !== said) marks.said.push(said);
      if (said && document.querySelector(".message-sending")) marks.whileSending = true;
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
  });
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(page.locator('[data-message-id="trail-inflight"] .message-markdown')).toContainText(
    "partner",
  );
  expect(await page.evaluate(() => (window as unknown as { marks: unknown }).marks)).toEqual({
    rows: 1,
    said: ["Trail Cook is thinking..."],
    whileSending: true,
  });
});

test("a reply keeps growing across a tool call, and its saved segment never disappears or doubles", async ({
  page,
}) => {
  const saved = "Looking at the north fence.",
    after = "Post two is loose, so I tightened the wire and checked the gate.";
  const reads: number[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/bots/trail/conversation") reads.push(Date.now());
  });
  await signIn(page);
  await assistants(page)
    .getByRole("button", { name: /Trail Cook/ })
    .click();
  // Every text the transcript showed, as it changed.
  await page.evaluate(() => {
    const region = document.querySelector('[role="region"][aria-label="Conversation"]')!;
    const seen: { at: number; text: string }[] = ((
      window as unknown as { seen: typeof seen }
    ).seen = []);
    new MutationObserver(() =>
      seen.push({ at: Date.now(), text: region.textContent ?? "" }),
    ).observe(region, { childList: true, subtree: true, characterData: true });
  });
  await page.getByRole("textbox", { name: "Message Trail Cook" }).fill("Walk the fence line");
  await page.getByRole("button", { name: "Send message" }).click();
  try {
    await expect(conversation(page).getByText(/Post two/)).toBeVisible({ timeout: 10_000 });
  } finally {
    await releaseChat();
  }
  await expect(conversation(page).getByText(after, { exact: true })).toBeVisible();
  const seen = await page.evaluate(
    () => (window as unknown as { seen: { at: number; text: string }[] }).seen,
  );

  // The segment's start never shows twice, not even as a saved copy beside a live tail still catching up.
  // Once it showed whole, every later view holds it: never dropped.
  const starts = (text: string) => text.split("Looking").length - 1;
  expect(seen.filter((view) => starts(view.text) > 1).map((view) => view.text)).toEqual([]);
  const whole = seen.findIndex((view) => view.text.includes(saved));
  expect(whole).toBeGreaterThanOrEqual(0);
  expect(
    seen
      .slice(whole)
      .filter((view) => !view.text.includes(saved))
      .map((view) => view.text),
  ).toEqual([]);

  // After the tool, the reply grew a word or so at a time, only ever forward, far more often than the chat read.
  const shown = (text: string) => {
    const tail = text.slice(text.indexOf("Post"));
    let length = 0;
    while (length < after.length && tail[length] === after[length]) length++;
    return length;
  };
  const lengths = seen.filter((view) => view.text.includes("Post")).map((view) => shown(view.text));
  // Post-tool text appeared while chat reads were held, regardless of how many deltas shared a frame.
  for (let index = 1; index < lengths.length; index++)
    expect(lengths[index], lengths.join(" ")).toBeGreaterThanOrEqual(lengths[index - 1] ?? 0);
  const from = seen.find((view) => view.text.includes("Post"))!.at,
    to = seen.find((view) => view.text.includes(after))!.at;
  const steps = new Set(lengths).size,
    readsMeanwhile = reads.filter((at) => at >= from && at <= to).length;
  expect(steps, `${steps} growth steps, ${readsMeanwhile} reads`).toBeGreaterThan(
    readsMeanwhile + 3,
  );
});

test("a notification tapped while the app is open switches its chat without reloading it", async ({
  page,
}) => {
  await signIn(page);
  await assistants(page)
    .getByRole("button", { name: /Ranch Hand/ })
    .click();
  await expect(conversation(page).getByText("Morning. The north fence is fixed.")).toBeVisible();
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await page.evaluate(() => {
    (window as unknown as { sameDocument: boolean }).sameDocument = true;
  });

  // The worker's own tap handler, minus the notification: Playwright cannot click one.
  await tapNotification(page, "/?bot=trail");
  await expect(page.getByRole("textbox", { name: "Message Trail Cook" })).toBeVisible();
  expect(new URL(page.url()).searchParams.get("bot")).toBe("trail");
  expect(
    await page.evaluate(() => (window as unknown as { sameDocument?: boolean }).sameDocument),
  ).toBe(true);
});

test("a long multi-line draft stays capped at its max height without leaving dead space inside the composer", async ({
  page,
}) => {
  await signIn(page);
  await assistants(page)
    .getByRole("button", { name: /Ranch Hand/ })
    .click();
  const field = page.getByRole("textbox", { name: "Message Ranch Hand" });
  const draft = Array.from(
    { length: 24 },
    (_, line) => `${line + 1}. Portal configuration step with enough text to wrap cleanly.`,
  ).join("\n");
  await field.fill(draft);

  const metrics = await field.evaluate((input) => {
    const form = input.closest("form")!;
    const fieldRect = input.getBoundingClientRect();
    const formRect = form.getBoundingClientRect();
    return {
      layout: form.dataset.layout,
      inlineHeight: input.style.height,
      scrolls: input.scrollHeight > input.clientHeight,
      fieldHeight: fieldRect.height,
      formHeight: formRect.height,
      extraChrome: formRect.height - fieldRect.height,
    };
  });
  expect(metrics.layout).toBe("stacked");
  expect(metrics.inlineHeight).toBe("");
  expect(metrics.scrolls).toBe(true);
  expect(metrics.fieldHeight).toBeLessThanOrEqual(205);
  expect(metrics.extraChrome).toBeLessThanOrEqual(70);

  await field.fill("");
  const cleared = await field.evaluate((input) => {
    const form = input.closest("form")!;
    return { layout: form.dataset.layout, formHeight: form.getBoundingClientRect().height };
  });
  expect(cleared.layout).toBe("inline");
  expect(cleared.formHeight).toBeLessThanOrEqual(60);
});

test.describe("on a phone held sideways with its on-screen keyboard up", () => {
  test.use({ viewport: { width: 844, height: 390 }, isMobile: true, hasTouch: true });

  test("a long draft scrolls inside the message box and Send stays on screen to tap", async ({
    page,
  }) => {
    // Chromium shows no keyboard. Safari reports one as a visual viewport shorter than the page, so this one
    // shrinks to 190px, what a landscape iPhone leaves above its keyboard, and then to 140px.
    await page.addInitScript(() => {
      const viewport = Object.assign(new EventTarget(), {
        height: innerHeight,
        width: innerWidth,
        scale: 1,
        pageTop: 0,
        pageLeft: 0,
        offsetTop: 0,
        offsetLeft: 0,
      });
      Object.defineProperty(window, "visualViewport", { value: viewport });
      (window as unknown as { openKeyboard(height: number): void }).openKeyboard = (height) => {
        viewport.height = height;
        viewport.dispatchEvent(new Event("resize"));
      };
    });
    await signIn(page);
    await assistants(page)
      .getByRole("button", { name: /Ranch Hand/ })
      .click();
    const field = page.getByRole("textbox", { name: "Message Ranch Hand" });
    await field.tap();
    const draft = Array.from({ length: 8 }, (_, line) => `Line ${line + 1} of the feed order`).join(
      "\n",
    );
    await field.fill(draft);
    const send = page.getByRole("button", { name: "Send message" });
    // 140px leaves less than the header and the composer need together, so the header gives way, not Send.
    for (const visible of [190, 140]) {
      await page.evaluate(
        (height) =>
          (window as unknown as { openKeyboard(height: number): void }).openKeyboard(height),
        visible,
      );
      const box = (await send.boundingBox())!;
      expect(
        { top: box.y >= 0, bottom: box.y + box.height <= visible },
        `Send at ${box.y} to ${box.y + box.height} of ${visible}`,
      ).toEqual({ top: true, bottom: true });
      // Nothing covers it, so a tap at its center reaches it.
      expect(
        await send.evaluate((button) => {
          const { left, top, width, height } = button.getBoundingClientRect();
          return button.contains(document.elementFromPoint(left + width / 2, top + height / 2));
        }),
      ).toBe(true);
      // The draft scrolls inside its own box, and the app fits the frame without the shell scrolled to show it.
      expect(
        await field.evaluate((input) => {
          const own = input.getBoundingClientRect(),
            form = input.closest("form")!.getBoundingClientRect();
          return {
            scrolls: input.scrollHeight > input.clientHeight,
            inForm: own.top >= form.top && own.bottom <= form.bottom,
            shellScrolled: document.querySelector(".app-shell")!.scrollTop,
          };
        }),
      ).toEqual({ scrolls: true, inForm: true, shellScrolled: 0 });
    }

    await send.tap();
    await expect(conversation(page).getByText(`Howdy, partner. You said: ${draft}`)).toBeAttached();
    await expect(field).toBeFocused();
  });
});

test.describe("on a phone held upright", () => {
  // The page route below fills the transcript, and WebKit sends a worker-controlled page's requests past it.
  test.use({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: "block",
  });
  test.beforeEach(async ({ page }) => {
    // As in the sideways test: Safari reports its keyboard as a shorter visual viewport.
    await page.addInitScript(() => {
      const viewport = Object.assign(new EventTarget(), {
        height: innerHeight,
        width: innerWidth,
        scale: 1,
        pageTop: 0,
        pageLeft: 0,
        offsetTop: 0,
        offsetLeft: 0,
      });
      Object.defineProperty(window, "visualViewport", { value: viewport });
      (window as unknown as { openKeyboard(height: number): void }).openKeyboard = (height) => {
        viewport.height = height;
        viewport.dispatchEvent(new Event("resize"));
      };
    });
    await page.route("**/api/bots/ranch/conversation*", async (route) => {
      const headers = { ...route.request().headers() };
      delete headers["if-none-match"];
      const response = await route.fetch({ headers }),
        body = await response.json();
      body.messages.push(
        ...Array.from({ length: 24 }, (_, index) => ({
          id: `filler-${index}`,
          role: index % 2 ? "assistant" : "user",
          text: `Fence check ${index + 1}: the posts along the north line are still standing.`,
          createdAt: `2026-11-05T14:${String(index + 10).padStart(2, "0")}:00Z`,
        })),
      );
      await route.fulfill({
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
        json: body,
      });
    });
  });
  const openKeyboard = (page: Page, height: number) =>
    page.evaluate(
      (visible) =>
        (window as unknown as { openKeyboard(height: number): void }).openKeyboard(visible),
      height,
    );

  test("the message box floats over the transcript, whose latest message rests just above it", async ({
    page,
  }) => {
    await signIn(page);
    await assistants(page)
      .getByRole("button", { name: /Ranch Hand/ })
      .click();
    const latest = conversation(page).getByText("Fence check 24:", { exact: false });
    await expect(latest).toBeVisible();
    const layout = () =>
      page.evaluate(() => {
        const transcript = document.querySelector(".transcript")!.getBoundingClientRect(),
          area = document.querySelector(".composer-area")!,
          box = area.querySelector(".composer")!.getBoundingClientRect(),
          last = [...document.querySelectorAll(".transcript-content .message")].at(-1)!;
        // Beside the box, in the area's own padding: a tap there reaches the transcript.
        const gap = document.elementFromPoint(4, box.top + box.height / 2);
        return {
          underArea: transcript.bottom - area.getBoundingClientRect().bottom,
          lastClear: last.getBoundingClientRect().bottom <= box.top,
          gapReachesTranscript: !!gap?.closest(".transcript"),
        };
      });
    await expect
      .poll(layout)
      .toEqual({ underArea: 0, lastClear: true, gapReachesTranscript: true });

    // A draft that grows the box keeps the latest message above it.
    const field = page.getByRole("textbox", { name: "Message Ranch Hand" });
    await field.fill("One\nTwo\nThree\nFour");
    await expect
      .poll(layout)
      .toEqual({ underArea: 0, lastClear: true, gapReachesTranscript: true });

    // Above a portrait keyboard the box still sits on it, the latest message above it, and Send in reach.
    await field.tap();
    await openKeyboard(page, 480);
    await expect
      .poll(layout)
      .toEqual({ underArea: 0, lastClear: true, gapReachesTranscript: true });
    const send = (await page.getByRole("button", { name: "Send message" }).boundingBox())!;
    expect(send.y + send.height).toBeLessThanOrEqual(480);
  });

  // The end padding grows with the box; a draft growing there is not the reply filling the space below.
  test("a sent message held near the top stays there while the next draft grows and clears", async ({
    page,
  }) => {
    // A shorter phone, where the box's height, and so the transcript's end padding, lands on fractions of a pixel.
    await page.setViewportSize({ width: 390, height: 582 });
    await signIn(page);
    await assistants(page)
      .getByRole("button", { name: /Ranch Hand/ })
      .click();
    const field = page.getByRole("textbox", { name: "Message Ranch Hand" });
    await field.fill("Is the gate latched?");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(
      conversation(page).getByText("Howdy, partner. You said: Is the gate latched?", {
        exact: true,
      }),
    ).toBeVisible();
    const sentTop = () =>
      page.evaluate(() => {
        const sent = [...document.querySelectorAll(".transcript-content .message-user")].at(-1)!;
        return Math.round(
          sent.getBoundingClientRect().top -
            document.querySelector(".transcript")!.getBoundingClientRect().top,
        );
      });
    await expect.poll(sentTop).toBeLessThan(80);
    const held = await sentTop();
    await field.tap();
    await openKeyboard(page, 355);
    await field.fill(Array.from({ length: 12 }, (_, line) => `Line ${line + 1}`).join("\n"));
    await field.fill("");
    await openKeyboard(page, 582);
    await expect.poll(sentTop).toBe(held);
  });
});

test.describe("transcript image responses", () => {
  // Page routes must see the conversation and image requests.
  test.use({ serviceWorkers: "block" });
  test("a transcript image that fails to load keeps the space it held while loading", async ({
    page,
    allowConsoleError,
  }) => {
    // Chromium logs the image's 404. Nothing else is excused.
    allowConsoleError.push(/status of 404/);
    let fail = () => {};
    const failing = new Promise<void>((resolve) => {
      fail = resolve;
    });
    await page.route("**/api/files/*", async (route) => {
      await failing;
      await route.fulfill({ status: 404 });
    });
    // Read whole every time, so the image's message is in each read.
    await page.route("**/api/bots/ranch/conversation*", async (route) => {
      const headers = { ...route.request().headers() };
      delete headers["if-none-match"];
      const response = await route.fetch({ headers }),
        body = await response.json();
      body.messages.push({
        id: "photo",
        role: "assistant",
        text: "The gate.",
        createdAt: "2026-11-05T14:00:00Z",
        files: [{ id: "missing-gate", name: "gate.png", mime: "image/png" }],
      });
      await route.fulfill({
        status: 200,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
        json: body,
      });
    });
    await signIn(page);
    await assistants(page)
      .getByRole("button", { name: /Ranch Hand/ })
      .click();
    const link = conversation(page).locator('[data-message-id="photo"] .file-link');
    await expect(link).toBeVisible();
    const loading = (await link.boundingBox())!;
    fail();
    await expect
      .poll(() =>
        link.evaluate((item) => {
          const image = item.querySelector("img");
          return !image || (image.complete && image.naturalWidth === 0);
        }),
      )
      .toBe(true);
    expect((await link.boundingBox())!.height).toBe(loading.height);
    await expect(link.getByText("Couldn't load this image")).toBeVisible();
  });

  // A tall screenshot hits the 400 px height cap; its frame narrows to keep the image's ratio, so no bars show beside it.
  for (const [width, height] of [
    [1280, 800],
    [390, 844],
  ] as const) {
    test(`a transcript image fills a frame of its own ratio within the caps, ${width} px wide`, async ({
      page,
    }) => {
      await page.setViewportSize({ width, height });
      const shapes = { tall: [1170, 2532], panorama: [2520, 1080], photo: [1800, 1200] } as Record<
        string,
        [number, number]
      >;
      await page.route("**/api/files/*", (route) => {
        const key = decodeURIComponent(route.request().url().split("/").pop() ?? "");
        const shape = shapes[key];
        if (!shape) throw new Error(`Unknown file shape: ${key}`);
        const [w, h] = shape;
        return route.fulfill({
          status: 200,
          contentType: "image/svg+xml",
          body: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#4a7"/></svg>`,
        });
      });
      await page.route("**/api/bots/ranch/conversation*", async (route) => {
        const headers = { ...route.request().headers() };
        delete headers["if-none-match"];
        const response = await route.fetch({ headers }),
          body = await response.json();
        body.messages.push(
          ...Object.keys(shapes).map((id, index) => ({
            id: `photo-${id}`,
            role: "assistant",
            text: `The ${id}.`,
            createdAt: `2026-11-05T14:0${index}:00Z`,
            files: [{ id, name: `${id}.svg`, mime: "image/svg+xml" }],
          })),
        );
        await route.fulfill({
          status: 200,
          headers: { "content-type": "application/json", "cache-control": "no-store" },
          json: body,
        });
      });
      await signIn(page);
      await assistants(page)
        .getByRole("button", { name: /Ranch Hand/ })
        .click();
      const frames = conversation(page).locator(".file-frame");
      await expect(frames).toHaveCount(3);
      await expect
        .poll(() =>
          frames.evaluateAll((items) =>
            items.every((item) => (item.querySelector("img") as HTMLImageElement).complete),
          ),
        )
        .toBe(true);
      for (const [id, [w, h]] of Object.entries(shapes)) {
        const frame = conversation(page).locator(`[data-message-id="photo-${id}"] .file-frame`);
        // The reshape is a state update after load; its frame takes the ratio on the next render.
        await expect
          .poll(async () => {
            const box = (await frame.boundingBox())!;
            return Math.abs(box.width / box.height / (w / h) - 1);
          })
          .toBeLessThan(0.01);
        const box = (await frame.boundingBox())!,
          link = (await conversation(page)
            .locator(`[data-message-id="photo-${id}"] .file-link`)
            .boundingBox())!;
        expect(box.height).toBeLessThanOrEqual(400.5);
        // The frame fills its card, so the card shows no space beside the image either.
        expect(Math.abs(link.width - box.width)).toBeLessThanOrEqual(2);
      }
    });
  }
});
