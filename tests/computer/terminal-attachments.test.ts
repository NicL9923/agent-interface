import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  OutputHistory,
  TERMINAL_EXIT_GRACE_MS,
  TERMINAL_HISTORY_CHARS,
  TERMINAL_RESUME_MS,
  TerminalAttachments,
  type TerminalSink,
} from "../../src/server/terminal.js";

/** A terminal host at its pipes: what the server writes to it, and the JSON lines it answers. */
function host(options: { withKill?: boolean } = {}) {
  const kill = options.withKill ? vi.fn(() => true) : undefined;
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    ...(kill ? { kill, exitCode: null as number | null, signalCode: null as string | null } : {}),
  });
  const ended = new Promise<void>((resolve) => child.stdin.on("finish", resolve));
  let stdinEnded = false;
  const written: string[] = [];
  child.stdin.on("data", (chunk: Buffer) => written.push(chunk.toString("utf8")));
  child.stdin.on("finish", () => (stdinEnded = true));
  return {
    child: child as never,
    emitter: child,
    kill,
    written,
    say: (...lines: unknown[]) =>
      child.stdout.write(lines.map((line) => JSON.stringify(line) + "\n").join("")),
    raw: (text: string) => child.stdout.write(text),
    ended,
    get detached() {
      return stdinEnded;
    },
  };
}
function sink() {
  const events: unknown[] = [];
  const value: TerminalSink = {
    output: (text) => events.push(["output", text]),
    error: (message) => events.push(["error", message]),
    exit: () => events.push(["exit"]),
    fail: (code, reason) => events.push(["fail", code, reason]),
    replaced: () => events.push(["replaced"]),
  };
  return { value, events };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const one = { userId: "one", session: "session-a" };

describe("OutputHistory", () => {
  it("answers what was written after an offset it holds, and nothing for one it does not", () => {
    const history = new OutputHistory(10);
    history.append("abc");
    history.append("");
    history.append("def");
    expect([history.start, history.end]).toEqual([0, 6]);
    expect(history.since(0)).toBe("abcdef");
    expect(history.since(4)).toBe("ef");
    expect(history.since(6)).toBe("");
    for (const offset of [7, -1, 1.5, Number.NaN]) expect(history.since(offset)).toBeUndefined();
  });

  it("drops the oldest output past its limit, cutting inside a chunk when it must", () => {
    const history = new OutputHistory(10);
    history.append("0123456");
    history.append("789AB");
    expect([history.start, history.end]).toEqual([2, 12]);
    expect(history.since(1)).toBeUndefined();
    expect(history.since(2)).toBe("23456789AB");
    history.append("x".repeat(25));
    expect([history.start, history.end]).toEqual([27, 37]);
    expect(history.since(27)).toBe("x".repeat(10));
    expect(history.since(26)).toBeUndefined();
  });

  it("holds the default limit across many small writes", () => {
    const history = new OutputHistory();
    for (let index = 0; index < TERMINAL_HISTORY_CHARS / 2; index++) history.append("ab\r\n");
    expect(history.end).toBe(TERMINAL_HISTORY_CHARS * 2);
    expect(history.start).toBe(TERMINAL_HISTORY_CHARS);
    expect(history.since(history.end - 8)).toBe("ab\r\nab\r\n");
  });
});

describe("TerminalAttachments", () => {
  beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] }));
  afterEach(() => vi.useRealTimers());

  it("joins the output of one read into one event and keeps it for a page that comes back", async () => {
    const attachments = new TerminalAttachments(),
      shell = host(),
      page = sink();
    const attachment = attachments.start(one, shell.child, true);
    attachment.attach(page.value);
    shell.say(
      { type: "ready" },
      { type: "output", data: "a" },
      { type: "output", data: "b" },
      { type: "output", data: "c" },
    );
    await tick();
    expect(page.events).toEqual([["output", "abc"]]);
    attachment.detach(page.value, attachments.wait);
    expect(shell.detached).toBe(false);
    // Output while no page holds it is kept for the page.
    shell.say({ type: "output", data: "missed" });
    await tick();
    expect(page.events).toHaveLength(1);
    const back = attachments.resume(one, attachment.id, 3);
    expect(back?.attachment).toBe(attachment);
    expect(back?.missed).toBe("missed");
    expect(attachments.resume(one, attachment.id, 0)?.missed).toBe("abcmissed");
  });

  it.each([
    ["another member", { userId: "two", session: "session-a" }],
    ["another sign-in of the same member", { userId: "one", session: "session-b" }],
  ])("never gives an attachment to %s", (_name, owner) => {
    const attachments = new TerminalAttachments(),
      shell = host();
    const attachment = attachments.start(one, shell.child, true);
    expect(attachments.resume(owner, attachment.id, 0)).toBeUndefined();
    expect(shell.detached).toBe(false);
  });

  it("detaches an attachment it can no longer resume from the page's offset", async () => {
    const attachments = new TerminalAttachments(),
      shell = host();
    const attachment = attachments.start(one, shell.child, true);
    shell.say({ type: "output", data: "abc" });
    await tick();
    expect(attachments.resume(one, attachment.id, 4)).toBeUndefined();
    await shell.ended;
    expect(attachments.resume(one, attachment.id, 3)).toBeUndefined();
    expect(attachments.size).toBe(0);
  });

  it("detaches a dropped page's tmux client once it has waited long enough", async () => {
    const attachments = new TerminalAttachments(),
      shell = host(),
      page = sink();
    const attachment = attachments.start(one, shell.child, true);
    attachment.attach(page.value);
    attachment.detach(page.value, attachments.wait);
    vi.advanceTimersByTime(TERMINAL_RESUME_MS - 1);
    expect(shell.detached).toBe(false);
    // Coming back in time cancels the wait.
    const back = sink();
    attachments.resume(one, attachment.id, 0)!.attachment.attach(back.value);
    vi.advanceTimersByTime(TERMINAL_RESUME_MS);
    expect(shell.detached).toBe(false);
    attachment.detach(back.value, attachments.wait);
    vi.advanceTimersByTime(TERMINAL_RESUME_MS);
    await shell.ended;
    expect(attachments.resume(one, attachment.id, 0)).toBeUndefined();
  });

  it("detaches at once a page that cannot resume, or one closed for breaking the rules", async () => {
    const attachments = new TerminalAttachments();
    const legacy = host(),
      broken = host(),
      page = sink();
    const old = attachments.start(one, legacy.child, false);
    old.attach(page.value);
    old.detach(page.value, attachments.wait);
    await legacy.ended;
    expect(attachments.resume(one, old.id, 0)).toBeUndefined();
    const rude = attachments.start(one, broken.child, true);
    rude.attach(page.value);
    rude.detach(page.value);
    await broken.ended;
    expect(attachments.size).toBe(0);
  });

  it("keeps a few waiting attachments per member, detaching the longest-waiting first", async () => {
    const attachments = new TerminalAttachments({ waitingPerUser: 2 });
    const shells = [host(), host(), host()],
      other = host();
    const opened = shells.map((shell) => attachments.start(one, shell.child, true));
    const theirs = attachments.start({ userId: "two", session: "s" }, other.child, true);
    for (const attachment of [opened[1], theirs, opened[0], opened[2]]) {
      const page = sink();
      attachment!.attach(page.value);
      attachment!.detach(page.value, attachments.wait);
    }
    await shells[1]!.ended;
    expect([shells[0]!.detached, shells[2]!.detached, other.detached]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it("hands an attachment to the page that takes it, telling the page that held it", () => {
    const attachments = new TerminalAttachments(),
      shell = host(),
      first = sink(),
      second = sink();
    const attachment = attachments.start(one, shell.child, true);
    attachment.attach(first.value);
    attachment.attach(second.value);
    expect(first.events).toEqual([["replaced"]]);
    // The first page's close no longer speaks for the attachment.
    attachment.detach(first.value, attachments.wait);
    expect(shell.detached).toBe(false);
  });

  it.each([
    ["a line that is not JSON", "not json\n"],
    ["a line past the limit", "x".repeat(256 * 1024 + 1)],
  ])("fails the page and detaches on %s from the host", async (_name, text) => {
    const attachments = new TerminalAttachments(),
      shell = host(),
      page = sink();
    const attachment = attachments.start(one, shell.child, true);
    attachment.attach(page.value);
    shell.raw(text);
    await shell.ended;
    expect(page.events).toEqual([["fail", 1011, "Invalid terminal output"]]);
    expect(attachments.size).toBe(0);
  });

  it("reports the shell's exit and the host's errors to the page, and forgets an exited attachment", async () => {
    const attachments = new TerminalAttachments(),
      shell = host(),
      page = sink();
    const attachment = attachments.start(one, shell.child, true);
    attachment.attach(page.value);
    shell.say({ type: "output", data: "bye" }, { type: "error", message: "Disk is full." });
    await tick();
    shell.emitter.emit("exit", 0);
    shell.emitter.emit("close", 0);
    expect(page.events).toEqual([["output", "bye"], ["error", "Disk is full."], ["exit"]]);
    expect(attachments.resume(one, attachment.id, 0)).toBeUndefined();
  });

  it("detaches every attachment, waiting or held, when the app closes", async () => {
    const attachments = new TerminalAttachments();
    const held = host(),
      waiting = host();
    attachments.start(one, held.child, true).attach(sink().value);
    const dropped = attachments.start(one, waiting.child, true),
      page = sink();
    dropped.attach(page.value);
    dropped.detach(page.value, attachments.wait);
    attachments.close();
    await Promise.all([held.ended, waiting.ended]);
    expect(attachments.size).toBe(0);
  });

  it("ignores writes from a replaced socket or after end", async () => {
    const attachments = new TerminalAttachments(),
      shell = host(),
      first = sink(),
      second = sink();
    const attachment = attachments.start(one, shell.child, true);
    attachment.attach(first.value);
    attachment.attach(second.value);
    expect(attachment.write(first.value, "stale\n")).toBe(true);
    expect(attachment.write(second.value, "live\n")).toBe(true);
    await tick();
    expect(shell.written.join("")).toBe("live\n");
    attachment.end();
    expect(attachment.write(second.value, "after-end\n")).toBe(true);
    await shell.ended;
    expect(shell.written.join("")).toBe("live\n");
  });

  it("caps active attachments per user, evicting oldest waiting first and refusing when all are held", async () => {
    const attachments = new TerminalAttachments({ activePerUser: 2, waitingPerUser: 2 });
    const first = host(),
      second = host(),
      third = host(),
      fourth = host(),
      other = host();
    const a = attachments.start(one, first.child, true);
    const b = attachments.start(one, second.child, true);
    const p1 = sink();
    a.attach(p1.value);
    b.attach(sink().value);
    // Another member's slot does not affect user one.
    attachments.start({ userId: "two", session: "s" }, other.child, true).attach(sink().value);
    // With both slots actively held, admitting a third fails and refuses to start it.
    expect(attachments.admit(one.userId)).toBe(false);
    expect(() => attachments.start(one, third.child, true)).toThrow(
      "Too many active terminal connections.",
    );
    await third.ended;
    // Once one slot waits, opening a new attachment evicts the waiting one and succeeds.
    a.detach(p1.value, attachments.wait);
    expect(attachments.admit(one.userId)).toBe(true);
    await first.ended;
    expect(second.detached).toBe(false);
    const c = attachments.start(one, fourth.child, true);
    c.attach(sink().value);
    expect(attachments.size).toBe(3);
  });

  it("escalates end() from stdin.end() to SIGTERM then SIGKILL, unless the child exits first", async () => {
    const attachments = new TerminalAttachments();
    const stubborn = host({ withKill: true });
    const a = attachments.start(one, stubborn.child, true);
    a.end();
    a.end();
    await stubborn.ended;
    expect(stubborn.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(TERMINAL_EXIT_GRACE_MS);
    expect(stubborn.kill).toHaveBeenCalledTimes(1);
    expect(stubborn.kill).toHaveBeenLastCalledWith("SIGTERM");
    vi.advanceTimersByTime(TERMINAL_EXIT_GRACE_MS);
    expect(stubborn.kill).toHaveBeenCalledTimes(2);
    expect(stubborn.kill).toHaveBeenLastCalledWith("SIGKILL");

    const polite = host({ withKill: true });
    const b = attachments.start(one, polite.child, true);
    b.end();
    await polite.ended;
    polite.emitter.emit("exit", 0);
    vi.advanceTimersByTime(TERMINAL_EXIT_GRACE_MS * 3);
    expect(polite.kill).not.toHaveBeenCalled();
  });
});
