import { afterEach, describe, expect, it } from "vitest";
import type { BrowserPageBridge } from "../../src/server/harness/native-computer.js";
import { ComputerLeaseLock } from "../../src/server/mcp/computer-tools.js";
import { createVaultMcpTools, generateTotpCode } from "../../src/server/mcp/vault-tools.js";
import { SecretRepository } from "../../src/server/store-secrets.js";
import { Store } from "../../src/server/store.js";
import { Conflict } from "../../src/shared/errors.js";

const ctx = { botId: "bot", ownerId: "alice", shared: false, mayAct: true };
const login = {
  id: "bank",
  label: "Bank",
  origin: "https://bank.example",
  identifierType: "username",
  identifier: "alice",
  password: "hunter2",
  otpSecret: "JBSWY3DPEHPK3PXP",
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const stores: Store[] = [];
afterEach(() => stores.splice(0).forEach((store) => store.close()));

function fixture(
  options: {
    onRequestLogin?: () => Promise<{
      status: "saved";
      loginId: string;
      label: string;
      origin: string;
      identifier: string;
    }>;
    onRequestCode?: (input: unknown) => Promise<{ status: "submitted"; code: string }>;
  } = {},
) {
  const store = new Store(":memory:");
  stores.push(store);
  const secrets = new SecretRepository(store);
  secrets.setSecret({ kind: "bot", id: "bot" }, "login:bank", JSON.stringify(login), "alice");
  const events: string[] = [];
  const codes: string[] = [];
  let clock = Date.UTC(2026, 10, 29, 12, 0, 10);
  const gate = deferred();
  let holdFill = false;
  const browserBridge: BrowserPageBridge = {
    currentOrigin: async () => ({ origin: login.origin, url: login.origin }),
    async fillLoginFields() {
      events.push("login:start");
      if (holdFill) await gate.promise;
      events.push("login:end");
      return { origin: login.origin, filledUsername: true, filledPassword: true, submitted: false };
    },
    async fillTotpField(input) {
      codes.push(input.code);
      events.push("totp:start");
      if (holdFill) await gate.promise;
      events.push("totp:end");
      return { origin: login.origin, filledCode: true, submitted: false };
    },
  };
  const lock = new ComputerLeaseLock();
  let session = true;
  const tools = createVaultMcpTools({
    secrets,
    browserBridge,
    lock,
    assertSession: () => {
      if (!session) throw new Conflict("This assistant's session is no longer available.");
    },
    ...(options.onRequestLogin !== undefined ? { onRequestLogin: options.onRequestLogin } : {}),
    ...(options.onRequestCode !== undefined ? { onRequestCode: options.onRequestCode } : {}),
    now: () => clock,
  });
  return {
    tools,
    secrets,
    codes,
    advance: (ms: number) => (clock += ms),
    clock: () => clock,
    lock,
    events,
    gate,
    hold: () => (holdFill = true),
    endSession: () => (session = false),
  };
}

describe("vault browser tools", () => {
  it("fills inside the shared computer lock, so a computer action waits its turn", async () => {
    const f = fixture();
    f.hold();
    const fill = f.tools.callTool(ctx, "vault_login_fill", { login_id: "bank" });
    await Promise.resolve();
    const other = f.lock.run(async () => {
      f.events.push("other");
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(f.events).toEqual(["login:start"]);
    f.gate.resolve();
    await Promise.all([fill, other]);
    expect(f.events).toEqual(["login:start", "login:end", "other"]);
  });

  it.each(["vault_login_fill", "vault_totp_fill"])(
    "%s does not fill once the reply that asked has ended, though it was already waiting",
    async (tool) => {
      const f = fixture();
      const busy = deferred();
      const held = f.lock.run(() => busy.promise);
      const fill = f.tools.callTool(ctx, tool, { login_id: "bank" });
      f.endSession();
      busy.resolve();
      await held;
      expect(await fill).toMatchObject({ isError: true });
      expect(f.events).toEqual([]);
    },
  );

  it("refuses a vault fill while a person holds the computer", async () => {
    const f = fixture();
    const handoff = deferred();
    const held = f.lock.runHandoff(() => handoff.promise);
    await Promise.resolve();
    expect(await f.tools.callTool(ctx, "vault_totp_fill", { login_id: "bank" })).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "handoff_active" } },
    });
    expect(f.events).toEqual([]);
    handoff.resolve();
    await held;
  });

  it.each(["vault_login_fill", "vault_totp_fill"])(
    "%s re-reads the login once the computer is free, so a login deleted while it waited is not filled",
    async (tool) => {
      const f = fixture();
      const busy = deferred();
      const other = f.lock.run(() => busy.promise);
      const fill = f.tools.callTool(ctx, tool, { login_id: "bank" });
      await Promise.resolve();
      f.secrets.deleteSecret({ kind: "bot", id: "bot" }, "login:bank");
      busy.resolve();
      await other;
      expect(await fill).toMatchObject({ isError: true });
      expect(JSON.stringify(await fill)).toContain("login_not_found");
      expect(f.events).toEqual([]);
    },
  );

  it.each(["vault_login_fill", "vault_totp_fill"])(
    "%s fills nothing when the assistant's session ended while it waited for the computer",
    async (tool) => {
      const f = fixture();
      const busy = deferred();
      const other = f.lock.run(() => busy.promise);
      const fill = f.tools.callTool(ctx, tool, { login_id: "bank" });
      await Promise.resolve();
      f.endSession();
      busy.resolve();
      await other;
      expect(await fill).toMatchObject({ isError: true });
      expect(JSON.stringify(await fill)).toContain("session is no longer available");
      expect(f.events).toEqual([]);
    },
  );

  it("makes the authenticator code when the computer is free, not when the fill was queued", async () => {
    const f = fixture();
    const busy = deferred();
    const other = f.lock.run(() => busy.promise);
    const fill = f.tools.callTool(ctx, "vault_totp_fill", { login_id: "bank" });
    await Promise.resolve();
    const queuedAt = f.clock();
    // The other computer action outlasts the 30-second step the queued fill started in.
    f.advance(45_000);
    busy.resolve();
    await other;
    expect((await fill).isError).toBeUndefined();
    expect(f.codes).toEqual([generateTotpCode(login.otpSecret, f.clock())]);
    expect(f.codes[0]).not.toBe(generateTotpCode(login.otpSecret, queuedAt));
  });

  it("does not enter a code a person supplied after the assistant's session ended", async () => {
    const answer = deferred<{ status: "submitted"; code: string }>();
    const f = fixture({ onRequestCode: () => answer.promise });
    const pending = f.tools.callTool(ctx, "vault_request_code", { origin: login.origin });
    await Promise.resolve();
    f.endSession();
    answer.resolve({ status: "submitted", code: "123456" });
    expect(await pending).toMatchObject({ isError: true });
    expect(f.events).toEqual([]);
  });

  it("asks for a code with the address it will be entered on, keeping the assistant's site name apart", async () => {
    const asked: unknown[] = [];
    const f = fixture({
      onRequestCode: async (input) => {
        asked.push(input);
        return { status: "submitted", code: "123456" };
      },
    });
    await f.tools.callTool(ctx, "vault_request_code", {
      origin: `${login.origin}/`,
      site: "Your electric company",
      hint: "Sent by text",
    });
    expect(asked).toEqual([
      expect.objectContaining({
        origin: login.origin,
        description: "Your electric company",
        hint: "Sent by text",
      }),
    ]);
  });

  it("enters a supplied code while the session is still valid", async () => {
    const f = fixture({ onRequestCode: async () => ({ status: "submitted", code: "123456" }) });
    const result = await f.tools.callTool(ctx, "vault_request_code", { origin: login.origin });
    expect(result.isError).toBeUndefined();
    expect(f.events).toEqual(["totp:start", "totp:end"]);
  });

  it.each(["vault_login_fill", "vault_totp_fill"])(
    "%s fills nothing unless the session is allowed to act",
    async (tool) => {
      const f = fixture();
      const { mayAct: _, ...unstated } = ctx;
      for (const session of [
        { ...ctx, scheduled: true, mayAct: false },
        { ...ctx, mayAct: false },
        unstated,
      ]) {
        expect(await f.tools.callTool(session, tool, { login_id: "bank" })).toMatchObject({
          isError: true,
          structuredContent: { error: { code: "not_allowed" } },
        });
      }
      expect(f.events).toEqual([]);
      expect(
        (await f.tools.callTool({ ...ctx, scheduled: true }, tool, { login_id: "bank" })).isError,
      ).toBeUndefined();
    },
  );

  it("refuses vault_request_login and vault_request_code immediately during scheduled runs", async () => {
    let loginCalls = 0;
    let codeCalls = 0;
    const f = fixture({
      onRequestLogin: async () => {
        loginCalls += 1;
        return {
          status: "saved",
          loginId: "new",
          label: "Bank",
          origin: login.origin,
          identifier: "alice",
        };
      },
      onRequestCode: async () => {
        codeCalls += 1;
        return { status: "submitted", code: "123456" };
      },
    });
    const scheduledCtx = { ...ctx, scheduled: true };

    const loginRes = await f.tools.callTool(scheduledCtx, "vault_request_login", {
      origin: login.origin,
      label: "Bank",
      purpose: "Sign in",
    });
    expect(loginRes).toMatchObject({
      isError: true,
      structuredContent: { ok: false, error: { code: "no_person" } },
    });

    const codeRes = await f.tools.callTool(scheduledCtx, "vault_request_code", {
      origin: login.origin,
    });
    expect(codeRes).toMatchObject({
      isError: true,
      structuredContent: { ok: false, error: { code: "no_person" } },
    });

    expect(loginCalls).toBe(0);
    expect(codeCalls).toBe(0);
    expect(f.events).toEqual([]);
  });

  it.each([
    ["vault_login_fill", {}, "invalid_arguments"],
    ["vault_totp_fill", {}, "invalid_arguments"],
  ])(
    "%s refuses arguments it cannot read before it touches the computer",
    async (tool, args, code) => {
      const f = fixture();
      expect(await f.tools.callTool(ctx, tool, args)).toMatchObject({
        isError: true,
        structuredContent: { error: { code } },
      });
      expect(f.events).toEqual([]);
    },
  );

  it.each(["vault_login_fill", "vault_totp_fill"])(
    "%s says the browser is unavailable when this server has none",
    async (tool) => {
      const tools = createVaultMcpTools({
        secrets: fixture().secrets,
        assertSession: () => {},
      });
      expect(await tools.callTool(ctx, tool, { login_id: "bank" })).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "browser_unavailable" } },
      });
    },
  );

  it("refuses a login that is not saved without waiting for the computer", async () => {
    const f = fixture();
    const busy = deferred();
    const other = f.lock.run(() => busy.promise);
    // Answered while another action still holds the computer.
    expect(await f.tools.callTool(ctx, "vault_login_fill", { login_id: "gone" })).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "login_not_found" } },
    });
    busy.resolve();
    await other;
  });
});
