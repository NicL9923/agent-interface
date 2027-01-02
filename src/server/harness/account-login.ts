/**
 * CLI sign-ins that live in one Unix account's own home, for assistants that run as that account.
 * Every command here goes through the same cross-account launch a turn uses, so the server never
 * reads or writes the token and never keeps a second copy of it.
 */
import { spawnHarnessProcess } from "./process-spawn.js";
import type { HarnessAuthStatus, HarnessLoginFlow } from "./driver.js";

export interface AccountCommand {
  command: string;
  args: readonly string[];
  osUser: string;
  env?: Record<string, string> | undefined;
  /** Makes a headless CLI keep its token in a file rather than a desktop keyring. */
  headlessFileStorage?: boolean | undefined;
}

export interface AccountCommandResult {
  code: number | null;
  output: string;
}

const OUTPUT_LIMIT = 32 * 1024;
const COMMAND_TIMEOUT_MS = 15_000;
const PROMPT_TIMEOUT_MS = 30_000;
const LOGIN_TTL_MS = 15 * 60_000;
// oxlint-disable-next-line no-control-regex -- strips ANSI CSI terminal escape sequences from CLI output
const TERMINAL_CODES = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function start({ command, args, osUser, env, headlessFileStorage }: AccountCommand) {
  const launched = spawnHarnessProcess(command, args, {
    cwd: "/",
    osUser,
    env,
    headlessFileStorage,
  });
  let output = "";
  const listeners = new Set<() => void>();
  const collect = (chunk: Buffer) => {
    output = (output + chunk.toString("utf8")).slice(-OUTPUT_LIMIT);
    for (const listener of listeners) listener();
  };
  launched.child.stdout.on("data", collect);
  launched.child.stderr.on("data", collect);
  // A CLI that exits before reading its input must not take the server down.
  launched.child.stdin.on("error", () => undefined);
  const exit = new Promise<number | null>((resolve) => {
    launched.child.once("close", (code) => resolve(code));
    launched.child.once("error", () => resolve(null));
  });
  return {
    ...launched,
    exit,
    output: () => output.replace(TERMINAL_CODES, ""),
    onOutput(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** Runs one CLI command as the account and returns what it printed. */
export async function runAsAccount(
  command: AccountCommand,
  timeoutMs = COMMAND_TIMEOUT_MS,
): Promise<AccountCommandResult> {
  const running = start(command);
  running.child.stdin.end();
  let timer: NodeJS.Timeout | undefined;
  const code = await Promise.race([
    running.exit,
    new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  await running.close().catch(() => undefined);
  return { code, output: running.output() };
}

export interface PasteCodeLogin extends AccountCommand {
  /** The vendor's sign-in page. Anything else the CLI prints is never offered as a link. */
  signInUrl: (url: URL) => boolean;
  /** Asks the CLI whether the account is signed in now. */
  status: () => Promise<HarnessAuthStatus>;
  promptTimeoutMs?: number | undefined;
  ttlMs?: number | undefined;
}

function findUrl(output: string, accepts: (url: URL) => boolean): string | undefined {
  // Only whole lines: a URL split across two reads is not offered half finished.
  for (const line of output.split("\n").slice(0, -1))
    for (const word of line.trim().split(/\s+/)) {
      if (!word.startsWith("https://") || !URL.canParse(word)) continue;
      if (accepts(new URL(word))) return word;
    }
  return undefined;
}

/**
 * Starts a CLI sign-in that prints a link and then reads the code the vendor shows the person. The
 * code goes to the CLI's input, and the CLI writes the token in its own account.
 */
export async function startPasteCodeLogin(login: PasteCodeLogin): Promise<HarnessLoginFlow> {
  return startCodeLogin(login);
}

export function startDeviceCodeLogin(
  login: PasteCodeLogin & {
    deviceCode: (output: string) => string | undefined;
  },
): Promise<HarnessLoginFlow> {
  return startCodeLogin(login, login.deviceCode);
}

async function startCodeLogin(
  login: PasteCodeLogin,
  deviceCode?: (output: string) => string | undefined,
): Promise<HarnessLoginFlow> {
  const running = start(login);
  function read(output: string) {
    const url = findUrl(output, login.signInUrl);
    const userCode = deviceCode?.(output);
    if (url && (!deviceCode || userCode)) return { url, userCode };
    return undefined;
  }
  const prompt = await new Promise<ReturnType<typeof read>>((resolve) => {
    const done = (value?: ReturnType<typeof read>) => {
      clearTimeout(timer);
      stop();
      resolve(value);
    };
    const stop = running.onOutput(() => {
      const found = read(running.output());
      if (found) done(found);
    });
    const timer = setTimeout(done, login.promptTimeoutMs ?? PROMPT_TIMEOUT_MS);
    void running.exit.then(() => done(read(`${running.output()}\n`)));
  });
  if (!prompt) {
    await running.close().catch(() => undefined);
    throw new Error(
      "The sign-in did not start. Check that the CLI is installed for every account.",
    );
  }
  const { url, userCode } = prompt;
  let cancelled = false;
  const expiry = setTimeout(() => void running.close(), login.ttlMs ?? LOGIN_TTL_MS);
  expiry.unref?.();
  const completion = running.exit.then(async (code) => {
    clearTimeout(expiry);
    await running.close().catch(() => undefined);
    if (cancelled) throw new Error("Sign-in was cancelled.");
    const status = await login.status();
    if (status.state === "connected") return status;
    throw new Error(
      code === 0
        ? "The sign-in did not finish. Start it again."
        : "That code was not accepted. Start the sign-in again to get a new one.",
    );
  });
  completion.catch(() => undefined);
  async function cancel() {
    cancelled = true;
    clearTimeout(expiry);
    await running.close();
  }
  if (userCode) return { kind: "device_code", url, userCode, completion, cancel };
  return {
    kind: "paste_code",
    url,
    completion,
    cancel,
    submit(code) {
      running.child.stdin.end(`${code}\n`);
    },
  };
}
