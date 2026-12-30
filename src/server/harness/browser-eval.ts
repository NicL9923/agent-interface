/**
 * Typechecked browser-page evaluation routines serialized for CDP `Runtime.evaluate`.
 *
 * Each routine is written as a self-contained TypeScript function with no module-scoped free
 * variables so `fn.toString()` stays valid inside Chrome's page or isolated execution world even
 * after bundling with `tsx`, Vite, or `bun build`.
 */

export const MAX_SNAPSHOT_TEXT = 12_000;

interface ShadowDomHelpers {
  deepQueryAll: (root: Document | ShadowRoot | Element, selector: string) => Element[];
  deepActiveElement: (root: Document | ShadowRoot | null) => Element | null;
  deepVisibleText: (root: Node | null, maxLen: number) => string;
  isUsableInput: (el: Element | null) => boolean;
  pickBest: <T extends Element>(elements: T[]) => T | null;
  setInputValue: (el: HTMLInputElement, value: string) => void;
  clickSubmitControl: (target: HTMLInputElement | null) => boolean;
}

function createShadowDomHelpers(): ShadowDomHelpers {
  const MAX_SHADOW_DEPTH = 16;
  const MAX_SHADOW_NODES = 2000;

  function deepQueryAll(root: Document | ShadowRoot | Element, selector: string): Element[] {
    const results: Element[] = [];
    const seenRoots = new Set<Document | ShadowRoot | Element>();
    const seenEls = new Set<Element>();
    const stack: Array<{ node: Document | ShadowRoot | Element; depth: number }> = [
      { node: root, depth: 0 },
    ];
    let visitedNodes = 0;
    while (stack.length > 0 && visitedNodes < MAX_SHADOW_NODES) {
      const item = stack.pop()!;
      const node = item.node;
      if (!node || seenRoots.has(node) || item.depth > MAX_SHADOW_DEPTH) continue;
      seenRoots.add(node);
      if (!("querySelectorAll" in node)) continue;
      for (const match of node.querySelectorAll(selector)) {
        if (!seenEls.has(match)) {
          seenEls.add(match);
          results.push(match);
        }
      }
      const descendants = node.querySelectorAll("*");
      const childRoots: ShadowRoot[] = [];
      for (let i = 0; i < descendants.length && visitedNodes < MAX_SHADOW_NODES; i++) {
        visitedNodes++;
        const el = descendants[i];
        if (el?.shadowRoot && !seenRoots.has(el.shadowRoot)) {
          childRoots.push(el.shadowRoot);
        }
      }
      for (let i = childRoots.length - 1; i >= 0; i--) {
        const childRoot = childRoots[i];
        if (childRoot) stack.push({ node: childRoot, depth: item.depth + 1 });
      }
    }
    return results;
  }

  function deepActiveElement(root: Document | ShadowRoot | null): Element | null {
    let active: Element | null = root && root.activeElement ? root.activeElement : null;
    const seen = new Set<Element>();
    let depth = 0;
    while (
      active &&
      active.shadowRoot &&
      active.shadowRoot.activeElement &&
      !seen.has(active) &&
      depth < MAX_SHADOW_DEPTH
    ) {
      seen.add(active);
      active = active.shadowRoot.activeElement;
      depth++;
    }
    return active;
  }

  function deepVisibleText(root: Node | null, maxLen: number): string {
    const parts: string[] = [];
    let total = 0;
    let visited = 0;
    const seen = new Set<Node>();
    const stack: Array<{ node: Node | null; depth: number }> = [{ node: root, depth: 0 }];
    while (stack.length > 0 && total < maxLen && visited < MAX_SHADOW_NODES) {
      const item = stack.pop()!;
      const node = item.node;
      if (!node || seen.has(node) || item.depth > MAX_SHADOW_DEPTH) continue;
      seen.add(node);
      visited++;
      if (node.nodeType === 3) {
        const text = (node.textContent || "").trim();
        if (text) {
          parts.push(text);
          total += text.length + 1;
        }
        continue;
      }
      if (node.nodeType === 1) {
        const tag = (node as Element).tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") continue;
      }
      const children = node.childNodes || [];
      for (let i = children.length - 1; i >= 0; i--) {
        const child = children[i];
        if (child) stack.push({ node: child, depth: item.depth });
      }
      if (node.nodeType === 1 && (node as Element).shadowRoot) {
        stack.push({ node: (node as Element).shadowRoot, depth: item.depth + 1 });
      }
    }
    return parts.join(" ").slice(0, maxLen);
  }

  function isUsableInput(el: Element | null): boolean {
    if (!el || (el as HTMLInputElement).disabled) return false;
    const type = ((el.getAttribute && el.getAttribute("type")) || "").toLowerCase();
    if (type === "hidden") return false;
    const style = typeof getComputedStyle === "function" ? getComputedStyle(el) : null;
    if (style && (style.display === "none" || style.visibility === "hidden")) return false;
    return true;
  }

  function hasLayoutBox(el: Element): boolean {
    if (!isUsableInput(el)) return false;
    const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
    return rect.width > 0 && rect.height > 0;
  }

  function pickBest<T extends Element>(elements: T[]): T | null {
    const usable = elements.filter(isUsableInput);
    return usable.find(hasLayoutBox) || usable[0] || null;
  }

  function setInputValue(el: HTMLInputElement, value: string): void {
    if (typeof el.focus === "function") el.focus();
    const proto = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value");
    if (proto && proto.set) proto.set.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true, composed: true }));
  }

  function enclosingSubmitScopes(target: HTMLInputElement | null): Array<ShadowRoot | Element> {
    const scopes: Array<ShadowRoot | Element> = [];
    if (!target) return scopes;
    if (target.form) scopes.push(target.form);
    let root: Node | null = typeof target.getRootNode === "function" ? target.getRootNode() : null;
    for (let level = 0; level < 4 && root && root !== document; level++) {
      const shadow = root as ShadowRoot;
      scopes.push(shadow);
      const host = shadow.host;
      if (!host) break;
      root = typeof host.getRootNode === "function" ? host.getRootNode() : null;
    }
    return scopes;
  }

  function clickSubmitControl(target: HTMLInputElement | null): boolean {
    const form = target && target.form ? target.form : null;
    if (form) {
      const formBtn = deepQueryAll(form, 'button[type="submit"],input[type="submit"]').find(
        isUsableInput,
      ) as HTMLElement | undefined;
      if (formBtn) {
        formBtn.click();
        return true;
      }
      if (typeof form.requestSubmit === "function") {
        form.requestSubmit();
        return true;
      }
      if (typeof form.submit === "function") {
        form.submit();
        return true;
      }
    }
    const submitLabel = /^(log\s*in|sign\s*in|submit|continue|next|verify|confirm)$/i;
    for (const scope of enclosingSubmitScopes(target)) {
      const directSubmit = deepQueryAll(scope, 'button[type="submit"],input[type="submit"]').find(
        isUsableInput,
      ) as HTMLElement | undefined;
      if (directSubmit) {
        directSubmit.click();
        return true;
      }
      const buttons = deepQueryAll(
        scope,
        'button,[role="button"],mwc-button,ha-button,input[type="button"]',
      );
      const matched = buttons.find((btn) => {
        if (!isUsableInput(btn)) return false;
        const label = (
          btn.textContent ||
          btn.getAttribute("value") ||
          btn.getAttribute("aria-label") ||
          ""
        ).trim();
        return submitLabel.test(label);
      }) as HTMLElement | undefined;
      if (matched) {
        const innerBtn = matched.shadowRoot
          ? (deepQueryAll(matched.shadowRoot, "button")[0] as HTMLElement | undefined)
          : undefined;
        (innerBtn || matched).click();
        return true;
      }
    }
    return false;
  }

  return {
    deepQueryAll,
    deepActiveElement,
    deepVisibleText,
    isUsableInput,
    pickBest,
    setInputValue,
    clickSubmitControl,
  };
}

function evaluateBrowserSnapshot(createHelpers: () => ShadowDomHelpers, maxText: number): string {
  const { deepQueryAll, deepVisibleText } = createHelpers();
  const bodyText = (document.body?.innerText || "").trim();
  const shadowText = deepVisibleText(document.body || document.documentElement, maxText);
  const text = (bodyText.length >= shadowText.length ? bodyText : shadowText).slice(0, maxText);
  const links = deepQueryAll(document, "a[href]")
    .slice(0, 40)
    .map((el) => {
      const a = el as HTMLAnchorElement;
      return {
        text: (a.textContent || "").trim().slice(0, 120),
        href: a.href,
      };
    });
  const inputs = deepQueryAll(document, "input,textarea,select")
    .slice(0, 40)
    .map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute("type") || "",
        name: el.getAttribute("name") || "",
        placeholder: el.getAttribute("placeholder") || "",
        ariaLabel: el.getAttribute("aria-label") || "",
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
      };
    });
  const buttons = deepQueryAll(
    document,
    "button,[role=button],input[type=submit],mwc-button,ha-button",
  )
    .slice(0, 40)
    .map((el) => {
      const rect = el.getBoundingClientRect();
      return {
        text: (el.textContent || el.getAttribute("value") || el.getAttribute("aria-label") || "")
          .trim()
          .slice(0, 120),
        x: Math.round(rect.x + rect.width / 2),
        y: Math.round(rect.y + rect.height / 2),
      };
    });
  return JSON.stringify({
    url: location.href,
    title: document.title,
    text,
    links,
    inputs,
    buttons,
  });
}

function evaluateFillLogin(
  createHelpers: () => ShadowDomHelpers,
  allowed: readonly string[],
  idVal: string,
  pwVal: string,
  doSubmit: boolean,
): string {
  const origin = window.location.origin;
  if (!allowed.includes(origin)) {
    return JSON.stringify({ error: "origin_mismatch", origin });
  }
  const { deepQueryAll, pickBest, setInputValue, clickSubmitControl } = createHelpers();
  const pwInput = pickBest(
    deepQueryAll(document, 'input[type="password"]'),
  ) as HTMLInputElement | null;
  const userSelectors = [
    'input[autocomplete="username"]',
    'input[autocomplete="email"]',
    'input[type="email"]',
    'input[type="tel"]',
    'input[name*="user" i]',
    'input[name*="email" i]',
    'input[name*="login" i]',
    'input[type="text"]',
    "input:not([type])",
  ];
  let userInput: HTMLInputElement | null = null;
  const searchScopes: Array<Document | Element> =
    pwInput && pwInput.form ? [pwInput.form, document] : [document];
  for (const scope of searchScopes) {
    for (const sel of userSelectors) {
      const candidates = deepQueryAll(scope, sel).filter((el) => el !== pwInput);
      const picked = pickBest(candidates) as HTMLInputElement | null;
      if (picked) {
        userInput = picked;
        break;
      }
    }
    if (userInput) break;
  }
  let filledUsername = false;
  let filledPassword = false;
  if (userInput) {
    setInputValue(userInput, idVal);
    filledUsername = true;
  }
  if (pwInput) {
    // Drawn as dots from here on, even if the page's "show password" control makes it a text field,
    // so neither a screenshot nor someone watching the desktop sees a saved password.
    pwInput.style.setProperty("-webkit-text-security", "disc", "important");
    setInputValue(pwInput, pwVal);
    filledPassword = true;
  }
  let submitted = false;
  if (doSubmit && (pwInput || userInput)) {
    submitted = clickSubmitControl(pwInput || userInput);
  }
  return JSON.stringify({ origin, filledUsername, filledPassword, submitted });
}

function evaluateFillTotp(
  createHelpers: () => ShadowDomHelpers,
  allowed: readonly string[],
  codeVal: string,
  doSubmit: boolean,
): string {
  const origin = window.location.origin;
  if (!allowed.includes(origin)) {
    return JSON.stringify({ error: "origin_mismatch", origin });
  }
  const {
    deepQueryAll,
    deepActiveElement,
    isUsableInput,
    pickBest,
    setInputValue,
    clickSubmitControl,
  } = createHelpers();
  const selectors = [
    'input[autocomplete="one-time-code"]',
    'input[name*="otp" i]',
    'input[name*="totp" i]',
    'input[name*="code" i]',
    'input[name*="token" i]',
    'input[inputmode="numeric"]',
  ];
  let target: HTMLInputElement | null = null;
  for (const sel of selectors) {
    const picked = pickBest(deepQueryAll(document, sel)) as HTMLInputElement | null;
    if (picked) {
      target = picked;
      break;
    }
  }
  if (!target) {
    const active = deepActiveElement(document);
    if (active && active.tagName === "INPUT" && isUsableInput(active)) {
      target = active as HTMLInputElement;
    }
  }
  let filledCode = false;
  if (target) {
    setInputValue(target, codeVal);
    filledCode = true;
  }
  let submitted = false;
  if (doSubmit && target) {
    submitted = clickSubmitControl(target);
  }
  return JSON.stringify({ origin, filledCode, submitted });
}

/** Builds the CDP page-evaluation script for `browser_snapshot` (traversing open shadow roots). */
export function buildBrowserSnapshotExpression(maxText = MAX_SNAPSHOT_TEXT): string {
  return `(${evaluateBrowserSnapshot.toString()})(${createShadowDomHelpers.toString()}, ${JSON.stringify(maxText)})`;
}

/** Builds the CDP page-evaluation script for `vault_login_fill` (origin-verified, Shadow DOM aware). */
export function buildFillLoginExpression(input: {
  expectedOrigins: readonly string[];
  identifier: string;
  password: string;
  submit: boolean;
}): string {
  return `(${evaluateFillLogin.toString()})(${createShadowDomHelpers.toString()}, ${JSON.stringify(input.expectedOrigins)}, ${JSON.stringify(input.identifier)}, ${JSON.stringify(input.password)}, ${JSON.stringify(input.submit)})`;
}

/** Builds the CDP page-evaluation script for `vault_totp_fill` (origin-verified, Shadow DOM aware). */
export function buildFillTotpExpression(input: {
  expectedOrigins: readonly string[];
  code: string;
  submit: boolean;
}): string {
  return `(${evaluateFillTotp.toString()})(${createShadowDomHelpers.toString()}, ${JSON.stringify(input.expectedOrigins)}, ${JSON.stringify(input.code)}, ${JSON.stringify(input.submit)})`;
}
