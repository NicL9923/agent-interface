import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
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
export const blockedOutput =
  /No usable sandbox|SUID sandbox helper binary|Failed to move to new namespace|FATAL:[^\]\n]*(?:sandbox|zygote_host|credentials\.cc)/;

/**
 * Starts the browser with a throwaway profile and the sandbox on, and stops it once it answers. Chrome
 * sets its sandbox up first and exits if it cannot. The sandbox is per binary (an AppArmor profile
 * names one), so only running that binary answers whether it works.
 *
 * It loads no page, because `--dump-dom` hangs on builds without `headless_command_resources.pak`, and
 * talks over a pipe, because any local account can use a DevTools port. The install tool asks the same
 * way: `probe` in .agents/tools/chrome-sandbox-profile.mjs.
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
        "--remote-debugging-pipe",
        "about:blank",
      ],
      {
        detached: true,
        stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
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
    // Listen before anything else: a browser that cannot run reports it here, and Bun then gives no
    // pipes. An unheard error would end the server.
    const exited = once(child, "exit") as Promise<[number | null, string | null]>;
    exited.catch(() => {});
    const [, , errors, commands, answers] = child.stdio as unknown as [
      null,
      null,
      Readable | null,
      Writable | null,
      Readable | null,
    ];
    const stop = () => {
      try {
        if (child.pid) signalGroup(child.pid, "SIGKILL");
      } catch {
        // A setuid helper cannot be signaled. It ends with the browser.
      }
    };
    let blocked: string | undefined;
    let partial = "";
    const read = (line: string) => {
      if (!blocked && blockedOutput.test(line)) blocked = line.trim().slice(0, 200);
    };
    errors?.setEncoding("utf8").on("data", (chunk: string) => {
      const lines = (partial + chunk).split("\n");
      partial = lines.pop()!.slice(-4096);
      lines.forEach(read);
    });
    let up = false;
    answers?.on("data", () => {
      up = true;
      stop();
    });
    for (const stream of [errors, commands, answers]) stream?.on("error", () => {});
    commands?.write('{"id":1,"method":"Browser.getVersion"}\0');
    const drained = errors ? once(errors, "close").catch(() => {}) : undefined;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, timeoutMs);
    let ending: string;
    try {
      const [code, signal] = await exited;
      ending = `exited ${code ?? `on ${signal}`}`;
      stop();
      // A helper that left the browser's process group can outlive it, holding stderr open.
      await Promise.race([drained, delay(500)]);
    } catch (error) {
      return { state: "unknown", detail: (error as Error).message.slice(0, 200) };
    } finally {
      clearTimeout(timer);
      for (const stream of [errors, commands, answers]) stream?.destroy();
    }
    read(partial);
    if (blocked) return { state: "blocked", detail: blocked };
    if (up) return { state: "works" };
    return {
      state: "unknown",
      detail: timedOut ? "The sandbox check timed out." : `The sandbox check ${ending}.`,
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
