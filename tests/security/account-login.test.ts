import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAsAccount, startPasteCodeLogin } from "../../src/server/harness/account-login.js";
import { createAntigravityDriver } from "../../src/server/harness/antigravity-driver.js";
import { createClaudeDriver } from "../../src/server/harness/claude-driver.js";

// The sudo boundary is the only fake: the real launch would need another Unix account. Every
// command runs as this user instead, with HOME pointed at a folder standing in for the account's.
const launches = vi.hoisted(() => [] as { args: readonly string[]; osUser?: string }[]);
const accountHome = vi.hoisted(() => ({ path: "" }));
vi.mock("../../src/server/harness/process-spawn.js", async (load) => {
  const real = await load<typeof import("../../src/server/harness/process-spawn.js")>();
  return {
    ...real,
    spawnHarnessProcess: (
      command: string,
      args: readonly string[],
      { osUser, ...options }: Parameters<typeof real.spawnHarnessProcess>[2],
    ) => {
      launches.push({ args, ...(osUser !== undefined ? { osUser } : {}) });
      return real.spawnHarnessProcess(command, args, {
        ...options,
        env: { ...options.env, FAKE_ACCOUNT_HOME: accountHome.path },
      });
    },
  };
});

const osUser = "wildbots-fixture";
let root: string;
let cli: string;

beforeEach(() => {
  launches.length = 0;
  root = mkdtempSync(join(tmpdir(), "account-login-"));
  accountHome.path = root;
  cli = join(root, "cli.cjs");
  // Behaves like the observed CLIs: prints the link, prompts without a newline, reads one line.
  writeFileSync(
    cli,
    `const fs = require("node:fs");
     const token = process.env.FAKE_ACCOUNT_HOME + "/token";
     const args = process.argv.slice(2).join(" ");
     const signedIn = () => fs.existsSync(token);
     if (args === "auth status --json") console.log(JSON.stringify({ loggedIn: signedIn() }));
     else if (args === "login --status") {
       if (!signedIn()) console.error("Error: not signed in; run 'agy login' to sign in");
       process.exit(signedIn() ? 0 : 1);
     }
     else if (args.endsWith("logout")) fs.rmSync(token, { force: true });
     else if (args.startsWith("auth login") || args.startsWith("login")) {
       const host = args.startsWith("auth") ? "claude.ai" : "accounts.google.com";
       console.log("Read https://docs.example.invalid/help first.");
       console.log("\\u001b[1mIf the browser didn't open, visit:\\u001b[0m");
       console.log("https://" + host + "/oauth/authorize?state=fixture");
       process.stdout.write("Paste code here if prompted > ");
       process.stdin.once("data", (data) => {
         if (data.toString().trim() !== "good-code") process.exit(1);
         fs.writeFileSync(token, "x");
         process.exit(0);
       });
     } else process.exit(2);`,
  );
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const drivers = {
  "Claude Code": {
    make: () => createClaudeDriver({ command: process.execPath, args: [cli] }),
    host: "claude.ai",
  },
  Antigravity: {
    make: () => createAntigravityDriver({ command: process.execPath, args: [cli] }),
    host: "accounts.google.com",
  },
};

describe.each(Object.entries(drivers))("%s in another account", (_name, { make, host }) => {
  const context = { osUser, cacheKey: "acct_fixture" };

  it("signs in with a pasted code, reports it, and signs out", async () => {
    const account = make().accountAuth!;
    expect(await account.status(context)).toMatchObject({ state: "signed_out" });

    const login = await account.startLogin(context);
    if (login.kind !== "paste_code") throw new Error(`Unexpected ${login.kind}`);
    expect(new URL(login.url).hostname).toBe(host);
    login.submit("good-code");
    expect(await login.completion).toMatchObject({ state: "connected" });

    await account.logout(context);
    expect(await account.status(context)).toMatchObject({ state: "signed_out" });
    // Every command was launched as the account, never as the server.
    expect(launches.length).toBeGreaterThan(3);
    expect(launches.every((launch) => launch.osUser === osUser)).toBe(true);
    // The code travels on the CLI's input, so it never shows in a process list.
    expect(launches.flatMap((launch) => launch.args)).not.toContain("good-code");
  });

  it("does not call a command that broke signed out", async () => {
    // Such as no network, a rate limit, or a host that would not switch accounts.
    writeFileSync(cli, `console.error("request failed: ENOTFOUND (429)"); process.exit(1);`);
    expect(await make().accountAuth!.status(context)).toMatchObject({ state: "unavailable" });
  });

  it("says so when the code is refused", async () => {
    const login = await make().accountAuth!.startLogin(context);
    if (login.kind !== "paste_code") throw new Error(`Unexpected ${login.kind}`);
    login.submit("stale-code");
    await expect(login.completion).rejects.toThrow("That code was not accepted");
  });

  it("stops the CLI when the person cancels", async () => {
    const login = await make().accountAuth!.startLogin(context);
    if (login.kind !== "paste_code") throw new Error(`Unexpected ${login.kind}`);
    await login.cancel();
    await expect(login.completion).rejects.toThrow("cancelled");
  });
});

it("fails plainly when the CLI never offers a sign-in link", async () => {
  const login = startPasteCodeLogin({
    command: process.execPath,
    args: ["-e", "console.log('https://docs.example.invalid/nope')"],
    osUser,
    signInUrl: (url) => url.hostname === "claude.ai",
    status: async () => ({ state: "signed_out" }),
  });
  await expect(login).rejects.toThrow("The sign-in did not start");
});

it("gives up on a command that never finishes", async () => {
  const result = await runAsAccount(
    { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], osUser },
    100,
  );
  expect(result.code).toBeNull();
});

it("signs in to Grok with a split browser link and checks and clears only that Unix login", async () => {
  const { createGrokDriver } = await import("../../src/server/harness/grok-driver.js");
  const driver = createGrokDriver({
    command: process.execPath,
    args: [cli],
    allowUserSwitch: true,
  });
  const account = driver.accountAuth!;
  const ctx = { osUser, cacheKey: "grok-cli" };
  writeFileSync(
    cli,
    `const fs=require('node:fs');
    const path=process.env.FAKE_ACCOUNT_HOME+"/token";
    const args=process.argv.slice(2).join(" ");
    if(args==="--no-auto-update login --device-auth"){
      console.error("https://example.invalid/ignore");
      console.error("https://cursor.com/api/auth/login?redirect_uri=https%3A%2F%2Fexample.invalid");
      process.stderr.write("  https://cursor.com/api/auth/log");
      setTimeout(()=>{console.error("in?redirect_uri=%2FloginDeepControl%3Fchallenge%3Dfixture%26uuid%3D123%26redirectTarget%3Dcli");fs.writeFileSync(path,"ok");},25);
    } else if(args==="--no-auto-update logout") fs.rmSync(path);
    else if(args.endsWith("agent stdio")){
      require('node:readline').createInterface({input:process.stdin}).on("line",line=>{
        const {id,method}=JSON.parse(line);
        if(method!=="initialize")process.exit(2);
        console.log(JSON.stringify({jsonrpc:"2.0",id,result:{protocolVersion:1,_meta:{agentVersion:"2.0.31",defaultAuthMethodId:fs.existsSync(path)?"grok.com":null}}}));
      });
    } else process.exit(2);`,
  );
  expect((await account.status(ctx)).state).toBe("signed_out");
  const flow = await account.startLogin(ctx);
  if (flow.kind !== "device_code") throw new Error("Expected a device code");
  expect(flow.userCode).toBeUndefined();
  expect(new URL(flow.url).origin).toBe("https://cursor.com");
  expect(new URL(flow.url).searchParams.get("redirect_uri")).toContain("challenge=fixture");
  expect((await flow.completion).state).toBe("connected");
  expect((await driver.listModels(ctx))[0]?.authenticated).toBe(true);
  await account.logout(ctx);
  expect((await account.status(ctx)).state).toBe("signed_out");
  expect(launches.every((launch) => launch.osUser === osUser)).toBe(true);
});
