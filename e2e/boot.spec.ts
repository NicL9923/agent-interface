import { assistants, chooseDark, expect, signIn, test } from "./fixtures.js";

// public/boot.js runs before the bundle. Routes need the worker blocked (see fixtures.ts).
test.use({ serviceWorkers: "block" });

test("the saved theme is painted and bootstrap read once, before the server answers", async ({
  page,
}) => {
  await signIn(page);
  await chooseDark(page);
  const reads: string[] = [];
  let answer!: () => void;
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route("**/api/bootstrap**", async (route) => {
    reads.push(new URL(route.request().url()).search);
    await held;
    await route.continue();
  });
  await page.reload();
  // The bundle has run and drawn the connecting screen, and nothing has answered.
  await expect(page.getByText("Connecting to your household")).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  expect(reads).toEqual(["?roster=lean"]);
  answer();
  await expect(assistants(page)).toBeVisible();
  expect(reads).toEqual(["?roster=lean"]);
});
