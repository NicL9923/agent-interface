import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { childEnv } from "./child-env.js";
import { execFileAsync, spawn, spawnSync } from "./child-process.js";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.js";
import { httpError } from "./http-error.js";
import { resolvePosixUser } from "./posix-user.js";

const host = fileURLToPath(
  new URL(
    import.meta.url.endsWith(".ts") ? "./terminal-host.ts" : "./terminal-host.js",
    import.meta.url,
  ),
);
// Cache tmux liveness briefly so rapid status polls do not spawn a subprocess on every request.
const AVAILABILITY_TTL_MS = 2_000;

/** The host builds the human shell's own environment; it needs only these two from here. */
const terminalHostEnvironment = () =>
  childEnv({
    inherit: "nothing",
    values: Object.fromEntries(
      (["PATH", "LANG"] as const).flatMap((name) => {
        const value = process.env[name];
        return value === undefined ? [] : [[name, value]];
      }),
    ),
  });

export class SystemTerminal {
  private readonly children = new Set<ChildProcessWithoutNullStreams>();
  readonly target: string;
  private readonly dependencies: boolean;
  private cachedAvailability?: { value: boolean; expiresAt: number };
  private availabilityCheck?: Promise<boolean> | undefined;

  private async probeAvailable(): Promise<boolean> {
    if (!this.dependencies || !this.config) return false;
    try {
      await execFileAsync(
        "tmux",
        ["-N", "-S", join(this.config.stateDirectory, "tmux.sock"), "show-options", "-s"],
        { env: childEnv(), timeout: 2000 },
      );
      return true;
    } catch {
      return false;
    }
  }

  /** Checks whether the tmux server is reachable without blocking the event loop. */
  async isAvailable(): Promise<boolean> {
    if (!this.dependencies || !this.config) return false;
    const now = Date.now();
    if (this.cachedAvailability && this.cachedAvailability.expiresAt > now)
      return this.cachedAvailability.value;
    this.availabilityCheck ??= this.probeAvailable()
      .then((value) => {
        this.cachedAvailability = { value, expiresAt: Date.now() + AVAILABILITY_TTL_MS };
        return value;
      })
      .finally(() => {
        this.availabilityCheck = undefined;
      });
    return this.availabilityCheck;
  }

  async getReason(): Promise<string | undefined> {
    return (await this.isAvailable())
      ? undefined
      : this.dependencies
        ? "The system terminal service is not running on this host."
        : "The installer has not enabled the system terminal on this host.";
  }

  constructor(private readonly config: Config["computerTerminal"]) {
    this.target = `${resolvePosixUser().username}@${hostname()}${config ? ` · ${config.cwd}` : ""}`;
    this.dependencies = Boolean(
      config &&
      existsSync(host) &&
      existsSync(config.cwd) &&
      (config.runtime.startsWith("/")
        ? existsSync(config.runtime)
        : spawnSync(config.runtime, ["--version"], { env: childEnv(), timeout: 2000 }).status ===
          0) &&
      spawnSync("tmux", ["-V"], { env: childEnv(), timeout: 2000 }).status === 0,
    );
    if (this.dependencies && config) {
      mkdirSync(config.stateDirectory, { recursive: true, mode: 0o700 });
      const info = lstatSync(config.stateDirectory);
      if (
        !info.isDirectory() ||
        info.isSymbolicLink() ||
        info.mode & 0o077 ||
        info.uid !== process.getuid?.()
      )
        throw new Error("Computer state must be an owner-only directory owned by the app account");
    }
  }
  sessionId(userId: string) {
    return "member-" + createHash("sha256").update(userId).digest("hex").slice(0, 32);
  }
  /** Member shell names on the running tmux server. */
  async sessions(): Promise<string[]> {
    if (!(await this.isAvailable()) || !this.config) return [];
    try {
      const { stdout } = await execFileAsync(
        "tmux",
        [
          "-N",
          "-S",
          join(this.config.stateDirectory, "tmux.sock"),
          "list-sessions",
          "-F",
          "#{session_name}",
        ],
        { env: childEnv(), timeout: 2000, encoding: "utf8" },
      );
      return stdout.split("\n").filter((name) => /^member-[a-f0-9]{32}$/.test(name));
    } catch {
      return [];
    }
  }
  private arguments(sessionId: string) {
    if (!this.dependencies || !this.config)
      throw httpError(409, "The installer has not enabled the system terminal on this host.");
    return [
      "run",
      "--no-env-file",
      "--no-install",
      host,
      "--socket",
      join(this.config.stateDirectory, "tmux.sock"),
      "--session",
      sessionId,
      "--cwd",
      this.config.cwd,
    ];
  }
  attach(userId: string) {
    const args = this.arguments(this.sessionId(userId));
    const child = spawn(this.config!.runtime, args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: terminalHostEnvironment(),
    });
    this.children.add(child);
    child.once("close", () => this.children.delete(child));
    return child;
  }
  end(userId: string) {
    return this.endSession(this.sessionId(userId));
  }
  async endSession(sessionId: string, timeoutMs = TERMINAL_END_TIMEOUT_MS) {
    if (!(await this.isAvailable()))
      throw httpError(
        409,
        (await this.getReason()) ?? "The system terminal service is not running on this host.",
      );
    const args = this.arguments(sessionId);
    const child = spawn(this.config!.runtime, [...args, "--end"], {
      stdio: "ignore",
      env: terminalHostEnvironment(),
    });
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      const timer = setTimeout(() => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Process may have exited concurrently.
        }
        done(() => reject(new Error("Timed out ending terminal session")));
      }, timeoutMs);
      timer.unref?.();
      child.once("error", (error) => done(() => reject(error)));
      child.once("exit", (code) =>
        done(() => (code === 0 ? resolve() : reject(new Error("Terminal could not be ended")))),
      );
    });
  }
  close() {
    for (const child of this.children) stopHostChild(child);
  }
}

/** Recent output an attachment keeps, so a page that drops can catch up on exactly what it missed. */
export const TERMINAL_HISTORY_CHARS = 256 * 1024;
/** How long a dropped page's tmux client waits for it to come back before it detaches. */
export const TERMINAL_RESUME_MS = 30_000;
/** Waiting attachments each member may hold; another detaches the one waiting longest. */
export const TERMINAL_WAITING_PER_USER = 4;
/** Total active attachments (waiting or held) each member may hold at once. */
export const TERMINAL_ACTIVE_PER_USER = 8;
/** Maximum time to wait for a tmux `--end` command before killing it. */
export const TERMINAL_END_TIMEOUT_MS = 5_000;
/** Grace period after ending a terminal host's stdin before escalating to SIGTERM, then SIGKILL. */
export const TERMINAL_EXIT_GRACE_MS = 2_000;
/** The most a terminal host line may hold before the server takes the host for broken. */
const MAX_HOST_LINE = 256 * 1024;
// Small appends join the last chunk, so the history stays a few dozen strings however chatty the shell.
const HISTORY_CHUNK = 8 * 1024;

/**
 * The recent output of one attachment, addressed by offset: the count of UTF-16 code units the shell
 * has written since the attachment opened, which a page counts the same way as it writes them.
 */
export class OutputHistory {
  private chunks: string[] = [];
  private held = 0;
  /** The offset just past the last output. */
  end = 0;
  constructor(private readonly limit = TERMINAL_HISTORY_CHARS) {}
  /** The oldest offset still held. */
  get start() {
    return this.end - this.held;
  }
  append(text: string) {
    if (!text) return;
    const last = this.chunks.length - 1;
    const lastChunk = last >= 0 ? this.chunks[last] : undefined;
    if (lastChunk !== undefined && lastChunk.length < HISTORY_CHUNK)
      this.chunks[last] = lastChunk + text;
    else this.chunks.push(text);
    this.held += text.length;
    this.end += text.length;
    while (this.held > this.limit) {
      const excess = this.held - this.limit,
        first = this.chunks[0];
      if (first === undefined) break;
      if (first.length <= excess) {
        this.chunks.shift();
        this.held -= first.length;
      } else {
        this.chunks[0] = first.slice(excess);
        this.held -= excess;
      }
    }
  }
  /** Everything written after `offset`, or undefined when that is older than what is held, or not yet written. */
  since(offset: number): string | undefined {
    if (!Number.isSafeInteger(offset) || offset < this.start || offset > this.end) return undefined;
    let skip = offset - this.start;
    const parts: string[] = [];
    for (const chunk of this.chunks) {
      if (skip >= chunk.length) {
        skip -= chunk.length;
        continue;
      }
      parts.push(skip ? chunk.slice(skip) : chunk);
      skip = 0;
    }
    return parts.join("");
  }
}

/** Where an attachment's events go while a page holds it. */
export interface TerminalSink {
  output(text: string): void;
  error(message: string): void;
  exit(): void;
  /** The host broke its protocol or its input; the page's connection closes with this code. */
  fail(code: number, reason: string): void;
  /** Another connection from the same sign-in took this attachment over. */
  replaced(): void;
}
/** Who may take an attachment back: the member, through the sign-in that opened it. */
export type TerminalOwner = { userId: string; session: string };
type HostChild = Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "stderr" | "on"> &
  Partial<
    Pick<ChildProcessWithoutNullStreams, "kill" | "exitCode" | "signalCode" | "once" | "off">
  >;
const stoppingChildren = new WeakSet<HostChild>();

function stopHostChild(child: HostChild, graceMs = TERMINAL_EXIT_GRACE_MS) {
  if (stoppingChildren.has(child)) return;
  stoppingChildren.add(child);
  try {
    if (!child.stdin.writableEnded && !child.stdin.destroyed) child.stdin.end();
  } catch {
    // Stdin may already be closed.
  }
  if (typeof child.kill !== "function") return;
  if (child.exitCode !== null && child.exitCode !== undefined) return;
  if (child.signalCode !== null && child.signalCode !== undefined) return;

  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let exited = false;
  const clearTimers = () => {
    clearTimeout(termTimer);
    if (killTimer) clearTimeout(killTimer);
  };
  const onExit = () => {
    exited = true;
    clearTimers();
  };
  const listen = typeof child.once === "function" ? child.once.bind(child) : child.on.bind(child);
  listen("exit", onExit);

  const termTimer = setTimeout(() => {
    if (exited) return;
    if (child.exitCode !== null && child.exitCode !== undefined) return;
    if (child.signalCode !== null && child.signalCode !== undefined) return;
    try {
      child.kill!("SIGTERM");
    } catch {
      return;
    }
    killTimer = setTimeout(() => {
      if (exited) return;
      if (child.exitCode !== null && child.exitCode !== undefined) return;
      if (child.signalCode !== null && child.signalCode !== undefined) return;
      try {
        child.kill!("SIGKILL");
      } catch {
        // Process already exited.
      }
    }, graceMs);
    killTimer.unref?.();
  }, graceMs);
  termTimer.unref?.();
}

/**
 * One tmux client and the output it wrote. It reads the host's JSON lines, joins the output in each
 * read into one event, and keeps it in its history. While no page holds it, it waits to be taken back.
 */
export const EXIT_DRAIN_MS = 250;

class TerminalAttachment {
  readonly id = randomBytes(16).toString("hex");
  readonly history = new OutputHistory();
  private sink?: TerminalSink | undefined;
  private pending = "";
  private exited = false;
  private gone = false;
  private exitTimer?: ReturnType<typeof setTimeout> | undefined;
  waitingSince?: number | undefined;
  waitTimer?: ReturnType<typeof setTimeout> | undefined;
  constructor(
    readonly owner: TerminalOwner,
    readonly child: HostChild,
    /** False for a page that cannot resume: it is ended as soon as its page leaves. */
    readonly resumable: boolean,
    private readonly forget: (attachment: TerminalAttachment) => void,
  ) {
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data: string) => this.read(data));
    child.stderr.resume();
    child.stdin.on("error", () => this.broken(1011, "Terminal disconnected"));
    child.on("error", () => {
      this.sink?.error("The terminal could not be opened.");
      this.broken(1011, "Terminal disconnected");
    });
    child.on("exit", () => {
      if (this.gone || this.exited) return;
      this.exited = true;
      // Stdio may still deliver final frames between exit and close; wait briefly for close.
      this.exitTimer = setTimeout(() => this.finishExit(), EXIT_DRAIN_MS);
      this.exitTimer.unref?.();
    });
    child.on("close", () => this.finishExit());
  }
  private finishExit() {
    if (this.gone) return;
    this.gone = true;
    clearTimeout(this.exitTimer);
    this.exitTimer = undefined;
    const sink = this.sink;
    this.sink = undefined;
    this.release();
    sink?.exit();
  }
  get ended() {
    return this.gone;
  }
  /** Gives this attachment's events to `sink`, taking it from any page that held it. */
  attach(sink: TerminalSink) {
    const previous = this.sink;
    this.sink = sink;
    clearTimeout(this.waitTimer);
    this.waitTimer = undefined;
    this.waitingSince = undefined;
    previous?.replaced();
  }
  /**
   * `sink`'s page left. With `wait`, a resumable attachment waits for it to come back; otherwise, as
   * for a page closed for breaking the rules, the tmux client detaches.
   */
  detach(sink: TerminalSink, wait?: (attachment: TerminalAttachment) => void) {
    if (this.sink !== sink) return;
    this.sink = undefined;
    if (this.gone || !this.resumable || !wait) this.end();
    else wait(this);
  }
  /** Detaches the tmux client, which leaves the shell running for the next attachment. */
  end() {
    if (!this.gone) {
      this.gone = true;
      clearTimeout(this.exitTimer);
      this.exitTimer = undefined;
      stopHostChild(this.child);
    }
    this.release();
  }
  write(sink: TerminalSink, line: string): boolean {
    if (this.gone || this.exited || this.sink !== sink) return true;
    return this.child.stdin.write(line);
  }
  private release() {
    clearTimeout(this.exitTimer);
    this.exitTimer = undefined;
    clearTimeout(this.waitTimer);
    this.waitTimer = undefined;
    this.forget(this);
  }
  private broken(code: number, reason: string) {
    const sink = this.sink;
    this.sink = undefined;
    this.end();
    sink?.fail(code, reason);
  }
  private read(data: string) {
    this.pending += data;
    let output = "",
      end: number;
    while ((end = this.pending.indexOf("\n")) !== -1) {
      if (end > MAX_HOST_LINE) return this.broken(1011, "Invalid terminal output");
      const line = this.pending.slice(0, end);
      this.pending = this.pending.slice(end + 1);
      let value: { type?: unknown; data?: unknown; message?: unknown };
      try {
        const parsed: unknown = JSON.parse(line);
        if (!parsed || typeof parsed !== "object")
          return this.broken(1011, "Invalid terminal output");
        value = parsed;
      } catch {
        return this.broken(1011, "Invalid terminal output");
      }
      if (value.type === "output" && typeof value.data === "string") output += value.data;
      else if (value.type === "error") {
        this.flush(output);
        output = "";
        this.sink?.error(
          typeof value.message === "string" ? value.message : "The shell reported an error.",
        );
      }
    }
    this.flush(output);
    if (this.pending.length > MAX_HOST_LINE) return this.broken(1011, "Invalid terminal output");
  }
  private flush(output: string) {
    if (!output) return;
    this.history.append(output);
    this.sink?.output(output);
  }
}

/**
 * The attachments pages may come back to. A page that drops keeps its tmux client for
 * `TERMINAL_RESUME_MS`; coming back with its stream and the offset it reached, it gets only what it missed.
 */
export class TerminalAttachments {
  private readonly open = new Map<string, TerminalAttachment>();
  // Orders waiting attachments, oldest first, even within one millisecond.
  private waits = 0;
  constructor(
    private readonly options: {
      resumeMs?: number;
      waitingPerUser?: number;
      activePerUser?: number;
    } = {},
  ) {}
  /**
   * Reserves room for one more attachment for `userId` under `activePerUser`.
   * Evicts the longest-waiting attachment first; returns false when all slots are actively held.
   */
  admit(userId: string): boolean {
    const limit = this.options.activePerUser ?? TERMINAL_ACTIVE_PER_USER;
    const owned = [...this.open.values()].filter(
      (attachment) => !attachment.ended && attachment.owner.userId === userId,
    );
    if (owned.length < limit) return true;
    const waiting = owned
      .filter((attachment) => attachment.waitingSince !== undefined)
      .sort((a, b) => a.waitingSince! - b.waitingSince!);
    let excess = owned.length - limit + 1;
    for (const old of waiting) {
      if (excess <= 0) break;
      old.end();
      excess--;
    }
    return excess <= 0;
  }
  /** Starts an attachment for `child`. Only a resumable one can be taken back. */
  start(owner: TerminalOwner, child: HostChild, resumable: boolean) {
    if (!this.admit(owner.userId)) {
      stopHostChild(child);
      throw httpError(429, "Too many active terminal connections.");
    }
    const attachment = new TerminalAttachment(owner, child, resumable, (gone) => {
      if (this.open.get(gone.id) === gone) this.open.delete(gone.id);
    });
    this.open.set(attachment.id, attachment);
    return attachment;
  }
  /**
   * The attachment `stream` names, with what it wrote after `offset`, when the same sign-in opened it
   * and it still holds that offset. A stream it no longer holds the offset for is ended, so its page
   * starts again from a fresh attachment's redraw.
   */
  resume(owner: TerminalOwner, stream: string, offset: number) {
    const attachment = this.open.get(stream);
    if (
      !attachment ||
      !attachment.resumable ||
      attachment.ended ||
      attachment.owner.userId !== owner.userId ||
      attachment.owner.session !== owner.session
    )
      return undefined;
    const missed = attachment.history.since(offset);
    if (missed === undefined) {
      attachment.end();
      return undefined;
    }
    return { attachment, missed };
  }
  /** Keeps a dropped page's attachment for it, detaching the member's longest-waiting one past the limit. */
  wait = (attachment: TerminalAttachment) => {
    attachment.waitingSince = ++this.waits;
    attachment.waitTimer = setTimeout(
      () => attachment.end(),
      this.options.resumeMs ?? TERMINAL_RESUME_MS,
    );
    attachment.waitTimer.unref?.();
    const waiting = [...this.open.values()]
      .filter(
        (other) =>
          other.owner.userId === attachment.owner.userId && other.waitingSince !== undefined,
      )
      .sort((a, b) => a.waitingSince! - b.waitingSince!);
    const limit = this.options.waitingPerUser ?? TERMINAL_WAITING_PER_USER;
    for (const old of waiting.slice(0, Math.max(0, waiting.length - limit))) old.end();
  };
  /** Attachments still open, waiting or held. */
  get size() {
    return this.open.size;
  }
  close() {
    for (const attachment of [...this.open.values()]) attachment.end();
  }
}
