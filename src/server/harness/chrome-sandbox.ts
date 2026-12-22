import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../child-env.js";
import { spawn } from "../child-process.js";
import { signalGroup } from "./process-spawn.js";

const DEFAULT_CHROME_BINS = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export function findChromeBinary(configured?: string): string | undefined {
  if (configured && existsSync(configured)) return configured;
  for (const candidate of DEFAULT_CHROME_BINS) if (existsSync(candidate)) return candidate;
  return undefined;
}

/** Shown in the computer panel to whoever in the household opens it. */
export const sandboxBlockedMessage =
  "The shared browser is off because this server blocks Chrome's security sandbox. Ask whoever runs WildBots to set it up. The hosting guide explains how.";

export type SandboxProbe = { state: "works" } | { state: "blocked" | "unknown"; detail: string };

// What Chrome prints when the host will not let it sandbox itself, as when AppArmor restricts
// unprivileged user namespaces and no profile covers this binary.
const blockedOutput =
  /No usable sandbox|SUID sandbox helper binary|Failed to move to new namespace|FATAL:[^\]\n]*(?:sandbox|zygote_host|credentials\.cc)/;

/** Printed once the browser is up. Chrome sets its sandbox up first and exits if it cannot. */
const started = /^DevTools listening on /m;

/**
 * Starts the browser with a throwaway profile and the sandbox on, and stops it once it is up. The
 * sandbox is per binary (an AppArmor profile names one), so only running that binary answers whether
 * it works. It loads no page: `--dump-dom` hangs on builds without `headless_command_resources.pak`.
 */
export async function probeChromeSandbox(
  binary: string,
  { timeoutMs = 20_000 }: { timeoutMs?: number } = {},
): Promise<SandboxProbe> {
  const directory = await mkdtemp(join(tmpdir(), "wildbots-sandbox-"));
  try {
    const child = spawn(
      binary,
      [
        "--headless=new",
        "--disable-gpu",
        "--disable-background-networking",
        "--no-first-run",
        "--no-default-browser-check",
        `--user-data-dir=${directory}`,
        "--remote-debugging-port=0",
        "about:blank",
      ],
      {
        detached: true,
        stdio: ["ignore", "ignore", "pipe"],
        env: childEnv({
          inherit: "nothing",
          values: {
            PATH: "/usr/bin:/bin",
            HOME: directory,
            XDG_CONFIG_HOME: directory,
            XDG_CACHE_HOME: directory,
            // Where Chrome puts its socket folder, which it leaves behind when stopped.
            TMPDIR: directory,
          },
        }),
      },
    );
    let output = "";
    let up = false;
    child.stderr.on("data", (chunk: Buffer) => {
      if (output.length < 64 * 1024) output += chunk.toString("utf8");
      if (up || !started.test(output)) return;
      up = true;
      if (child.pid) signalGroup(child.pid, "SIGKILL");
    });
    const drained = once(child.stderr, "close").catch(() => {});
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) signalGroup(child.pid, "SIGKILL");
    }, timeoutMs);
    let code: number | null;
    try {
      [code] = (await once(child, "exit")) as [number | null];
    } catch (error) {
      return { state: "unknown", detail: (error as Error).message.slice(0, 200) };
    } finally {
      clearTimeout(timer);
    }
    // Helpers that outlive the browser hold stderr open.
    if (child.pid) signalGroup(child.pid, "SIGKILL");
    await drained;
    const blocked = output.split("\n").find((line) => blockedOutput.test(line));
    if (blocked) return { state: "blocked", detail: blocked.trim().slice(0, 200) };
    if (up) return { state: "works" };
    return {
      state: "unknown",
      detail: timedOut ? "The sandbox check timed out." : `The sandbox check exited ${code}.`,
    };
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

const working = new Set<string>();
const running = new Map<string, Promise<SandboxProbe>>();

/** A binary that sandboxed once is not probed again; any other answer is checked again. */
export function chromeSandbox(binary: string): Promise<SandboxProbe> {
  if (working.has(binary)) return Promise.resolve({ state: "works" });
  let probe = running.get(binary);
  if (!probe) {
    probe = probeChromeSandbox(binary)
      .then((result) => {
        if (result.state === "works") working.add(binary);
        return result;
      })
      .finally(() => running.delete(binary));
    running.set(binary, probe);
  }
  return probe;
}
