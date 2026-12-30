// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildBrowserSnapshotExpression,
  buildFillLoginExpression,
  buildFillTotpExpression,
} from "../../src/server/harness/native-computer.js";

afterEach(() => {
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

function evaluatePageExpression(expression: string): string {
  // Simulates CDP Runtime.evaluate against the active jsdom window/document.
  // oxlint-disable-next-line no-eval -- executes generated CDP expressions against the active jsdom window/document
  return (0, eval)(expression) as string;
}

function buildHomeAssistantShadowLogin() {
  // Mirrors Home Assistant's <ha-authorize> -> <ha-auth-flow> -> <ha-form> -> <ha-textfield> Web Components.
  const authorize = document.createElement("ha-authorize");
  const authShadow = authorize.attachShadow({ mode: "open" });

  const heading = document.createElement("h1");
  heading.textContent = "Home Assistant";
  authShadow.appendChild(heading);

  const helpLink = document.createElement("a");
  helpLink.href = "https://www.home-assistant.io/docs/authentication/";
  helpLink.textContent = "Authentication help";
  authShadow.appendChild(helpLink);

  const authFlow = document.createElement("ha-auth-flow");
  const flowShadow = authFlow.attachShadow({ mode: "open" });
  authShadow.appendChild(authFlow);

  const userField = document.createElement("ha-textfield");
  const userShadow = userField.attachShadow({ mode: "open" });
  const userInput = document.createElement("input");
  userInput.type = "text";
  userInput.name = "username";
  userInput.autocomplete = "username";
  userInput.placeholder = "Username";
  userShadow.appendChild(userInput);
  flowShadow.appendChild(userField);

  const pwField = document.createElement("ha-textfield");
  const pwShadow = pwField.attachShadow({ mode: "open" });
  const pwInput = document.createElement("input");
  pwInput.type = "password";
  pwInput.name = "password";
  pwInput.autocomplete = "current-password";
  pwShadow.appendChild(pwInput);
  flowShadow.appendChild(pwField);

  const submitHost = document.createElement("mwc-button");
  submitHost.textContent = "Log in";
  const btnShadow = submitHost.attachShadow({ mode: "open" });
  const innerBtn = document.createElement("button");
  innerBtn.type = "button";
  innerBtn.textContent = "Log in";
  btnShadow.appendChild(innerBtn);
  flowShadow.appendChild(submitHost);

  document.body.appendChild(authorize);
  return { authorize, userInput, pwInput, innerBtn };
}

describe("Shadow DOM support in browser_snapshot, vault_login_fill, and vault_totp_fill", () => {
  it("browser_snapshot traverses nested open shadow roots for text, links, inputs, and buttons", () => {
    buildHomeAssistantShadowLogin();
    const raw = evaluatePageExpression(buildBrowserSnapshotExpression(4000));
    const snapshot = JSON.parse(raw) as {
      text: string;
      links: Array<{ text: string; href: string }>;
      inputs: Array<{ name: string; type: string }>;
      buttons: Array<{ text: string }>;
    };
    expect(snapshot.text).toContain("Home Assistant");
    expect(snapshot.links).toContainEqual({
      text: "Authentication help",
      href: "https://www.home-assistant.io/docs/authentication/",
    });
    expect(snapshot.inputs.map((i) => [i.name, i.type])).toEqual([
      ["username", "text"],
      ["password", "password"],
    ]);
    expect(snapshot.buttons.some((b) => b.text.includes("Log in"))).toBe(true);
  });

  it("fillLoginFields injects credentials across nested Shadow DOM boundaries with composed events and submits", () => {
    const { authorize, userInput, pwInput, innerBtn } = buildHomeAssistantShadowLogin();
    const composedInputs: string[] = [];
    authorize.addEventListener("input", (event) => {
      if (event.composed) composedInputs.push((event.composedPath()[0] as HTMLInputElement).name);
    });
    const clicked = vi.fn();
    innerBtn.addEventListener("click", clicked);

    const raw = evaluatePageExpression(
      buildFillLoginExpression({
        expectedOrigins: [window.location.origin],
        identifier: "ranch-admin",
        password: "ha-secret-password-999",
        submit: true,
      }),
    );
    const result = JSON.parse(raw) as {
      origin: string;
      filledUsername: boolean;
      filledPassword: boolean;
      submitted: boolean;
    };
    expect(result).toEqual({
      origin: window.location.origin,
      filledUsername: true,
      filledPassword: true,
      submitted: true,
    });
    expect(userInput.value).toBe("ranch-admin");
    expect(pwInput.value).toBe("ha-secret-password-999");
    expect(composedInputs).toEqual(["username", "password"]);
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it("fillLoginFields refuses mismatched origins before touching any Shadow DOM input", () => {
    const { userInput, pwInput } = buildHomeAssistantShadowLogin();
    const raw = evaluatePageExpression(
      buildFillLoginExpression({
        expectedOrigins: ["https://ha.other-origin.example.test"],
        identifier: "ranch-admin",
        password: "ha-secret-password-999",
        submit: true,
      }),
    );
    const result = JSON.parse(raw) as { error?: string; origin?: string };
    expect(result).toEqual({ error: "origin_mismatch", origin: window.location.origin });
    expect(userInput.value).toBe("");
    expect(pwInput.value).toBe("");
  });

  it("fillTotpField locates OTP inputs inside nested Shadow DOM and submits", () => {
    const host = document.createElement("ha-mfa");
    const root = host.attachShadow({ mode: "open" });
    const field = document.createElement("ha-textfield");
    const fieldRoot = field.attachShadow({ mode: "open" });
    const otpInput = document.createElement("input");
    otpInput.type = "text";
    otpInput.name = "code";
    otpInput.setAttribute("autocomplete", "one-time-code");
    fieldRoot.appendChild(otpInput);
    root.appendChild(field);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Verify";
    const clicked = vi.fn();
    btn.addEventListener("click", clicked);
    root.appendChild(btn);
    document.body.appendChild(host);

    const raw = evaluatePageExpression(
      buildFillTotpExpression({
        expectedOrigins: [window.location.origin],
        code: "287082",
        submit: true,
      }),
    );
    expect(JSON.parse(raw)).toEqual({
      origin: window.location.origin,
      filledCode: true,
      submitted: true,
    });
    expect(otpInput.value).toBe("287082");
    expect(clicked).toHaveBeenCalledTimes(1);
  });

  it("does not click unrelated document buttons outside the login form or enclosing shadow component", () => {
    // An unrelated global button on the page with a matching label.
    const unrelatedBtn = document.createElement("button");
    unrelatedBtn.type = "button";
    unrelatedBtn.textContent = "Continue";
    const unrelatedClicked = vi.fn();
    unrelatedBtn.addEventListener("click", unrelatedClicked);
    document.body.appendChild(unrelatedBtn);

    // Login inputs inside a shadow component that has NO submit button of its own.
    const host = document.createElement("custom-login");
    const root = host.attachShadow({ mode: "open" });
    const pw = document.createElement("input");
    pw.type = "password";
    pw.name = "password";
    root.appendChild(pw);
    document.body.appendChild(host);

    const raw = evaluatePageExpression(
      buildFillLoginExpression({
        expectedOrigins: [window.location.origin],
        identifier: "alice",
        password: "secret",
        submit: true,
      }),
    );
    expect(JSON.parse(raw)).toEqual({
      origin: window.location.origin,
      filledUsername: false,
      filledPassword: true,
      submitted: false,
    });
    expect(pw.value).toBe("secret");
    expect(unrelatedClicked).not.toHaveBeenCalled();
  });
});
