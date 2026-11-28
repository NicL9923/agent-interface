import type { Page } from "@playwright/test";
import { assistants, expect, signIn, test } from "./fixtures.js";
import { SCREENS } from "./screens.js";

// The build links home.css and shell.css after index.css, which holds the base styles and the motion layer; the dev
// server loads every component sheet before it. A rule that wins by position alone therefore shows in one and not the
// other. Each screen in e2e/screens.ts is read as built, then with index.css last and the component sheets in the reverse of the
// build's order, and its computed styles must not move. A difference names two rules of equal specificity that set the same property on the same element,
// which a check on selectors cannot find when the two selectors differ, as with Settings' notification row.
//
// `.agents/tools/diff-computed-styles.mjs` compares the build with the real dev server on the same screens, and
// e2e/cascade-layers.spec.ts reads them with and without the cascade layers.

/**
 * Compares every element's computed styles in the build's stylesheet order against the reversed order (index.css last
 * and component sheets reversed), with a second built read to drop anything still arriving on its own. Keeping the
 * comparison inside the page avoids serializing hundreds of thousands of computed style values across the protocol.
 */
const compareOrders = (page: Page) =>
  page.evaluate(() => {
    const links = [...document.querySelectorAll<HTMLLinkElement>("link[rel=stylesheet]")];
    // A disabled link has no sheet to read, so each one's rules are kept the first time.
    const sheets = ((window as unknown as { sheetRules?: Record<string, string> }).sheetRules ??=
      {});
    links.forEach((link, index) => {
      link.dataset.order ??= String(index);
      sheets[link.dataset.order] ??= Array.from(link.sheet!.cssRules, (rule) => rule.cssText).join(
        "\n",
      );
    });
    const isIndex = (link: HTMLLinkElement) => /\/index-[\w-]+\.css$/.test(link.href);
    const components = links.filter((link) => !isIndex(link));
    const all = getComputedStyle(document.body);
    const names = Array.from({ length: all.length }, (_, index) => all[index]!).filter(
      (property) => !property.startsWith("--"),
    );

    type Values = { values: string[]; joined: string };
    const readInOrder = (order: "built" | "reversed") => {
      const ordered =
        order === "built" ? links : [...components.slice().reverse(), ...links.filter(isIndex)];
      document.querySelectorAll("style[data-order]").forEach((style) => style.remove());
      for (const link of ordered) {
        const style = document.head.appendChild(document.createElement("style"));
        style.dataset.order = link.dataset.order;
        style.textContent = sheets[link.dataset.order!];
      }
      // A hovered control is still easing toward its hover color, and where it is differs by when it was read.
      const still = document.head.appendChild(document.createElement("style"));
      still.dataset.order = "transitions";
      still.textContent = "*, *::before, *::after { transition: none !important; }";
      links.forEach((link) => {
        link.disabled = true;
      });
      const found = new Map<string, Values>();
      const walk = (element: Element, path: string) => {
        const style = getComputedStyle(element);
        // A custom property is read through what it feeds. An ID a component generates differs between renders.
        const values = names.map((property) => {
          const value = style.getPropertyValue(property);
          return value.includes('url("#') ? value.replace(/url\("#[^"]*"\)/g, "url(#id)") : value;
        });
        found.set(path, { values, joined: values.join("\u0001") });
        [...element.children]
          .filter((child) => !["SCRIPT", "STYLE", "LINK"].includes(child.tagName))
          .forEach((child, index) =>
            walk(
              child,
              `${path} > ${child.tagName.toLowerCase()}${[...child.classList].map((name) => `.${name}`).join("")}:${index}`,
            ),
          );
      };
      walk(document.body, "body");
      return found;
    };

    const built = readInOrder("built");
    const other = readInOrder("reversed");
    type Move = { element: string; at: number };
    let moved: Move[] = [];
    for (const [element, a] of built) {
      const b = other.get(element);
      if (b && a.joined === b.joined) continue;
      names.forEach((_, at) => {
        if (a.values[at] !== b?.values[at]) moved.push({ element, at });
      });
    }
    if (moved.length) {
      // Content still arriving, such as a usage line, moves between two reads of one order; only a steady value counts.
      const again = readInOrder("built");
      moved = moved.filter(
        ({ element, at }) => again.get(element)?.values[at] === built.get(element)?.values[at],
      );
    }
    return {
      count: built.size * names.length,
      moved: moved.map(
        ({ element, at }) =>
          `${element} ${names[at]} ${built.get(element)?.values[at]} -> ${other.get(element)?.values[at]}`,
      ),
    };
  });

// One test per color scheme: sign in once and step through every screen on a clean document.
for (const colorScheme of ["light", "dark"] as const) {
  test(`screens read the same in the build's stylesheet order and the dev server's, ${colorScheme}`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    await signIn(page);
    for (const [index, [name, reach]] of SCREENS.entries()) {
      await test.step(name, async () => {
        if (index > 0) {
          await page.goto("/");
          await expect(assistants(page)).toBeVisible();
        }
        await reach(page);
        const read = await compareOrders(page);
        expect(read.count, `${name} read nothing`).toBeGreaterThan(100);
        // Each line names the screen, the element's path, the property and both values.
        expect(read.moved.map((line) => `${name}: ${line}`)).toEqual([]);
      });
    }
  });
}

// A layer's rank is set where its name first appears, so the statement that ranks them has to be the first layer rule
// the page meets. A component sheet ahead of it ranks components under base, and the base `button` rule then beats
// every component's own buttons. Both orders the screens above compare would be wrong together, so they cannot see it.
test("the built app ranks its cascade layers before any layered rule", async ({ page }) => {
  await signIn(page);
  await assistants(page)
    .getByRole("button", { name: /Ranch Hand/ })
    .click();
  await page.getByText("Morning. The north fence is fixed.").waitFor();
  const read = await page.evaluate(() => {
    let first: { kind: string; names: string[] } | undefined;
    for (const sheet of document.styleSheets) {
      for (const rule of sheet.cssRules) {
        if (rule instanceof CSSLayerStatementRule)
          first ??= { kind: "statement", names: [...rule.nameList] };
        else if (rule instanceof CSSLayerBlockRule) first ??= { kind: "block", names: [rule.name] };
      }
      if (first) break;
    }
    // A bare button with a component's class carries the cascade's answer for that class.
    const button = document.createElement("button");
    button.className = "reply-action";
    document.querySelector(".message")?.appendChild(button);
    return { first, border: getComputedStyle(button).borderTopWidth };
  });
  expect(read.first).toEqual({
    kind: "statement",
    names: ["theme", "base", "components", "motion", "utilities"],
  });
  // The base layer gives every button a 1 px border; a reply's action button removes it.
  expect(read.border).toBe("0px");
});

// The lit edge is drawn with the button's own drop shadow, not in place of it.
test("the jump button keeps its drop shadow under the dark lit edge", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await signIn(page);
  const shadow = await page.evaluate(() => {
    const button = document.body.appendChild(document.createElement("button"));
    button.className = "jump-latest";
    return getComputedStyle(button).boxShadow;
  });
  // The edge is an inset, one pixel down; the drop is the button's 22 px blur.
  expect(shadow).toMatch(/inset/);
  expect(shadow).toContain("0px 6px 22px");
});
