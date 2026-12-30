// @vitest-environment jsdom
import { act, createElement, StrictMode } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialPanel } from "../../src/app/view";
import { ComputerPanel } from "../../src/components/ComputerPanel";
import { ComputerPeek } from "../../src/components/ComputerPeek";
import { usesComputer } from "../../src/components/ComputerHandoffCard";
import { api, ApiError, write } from "../../src/client-api";
import type { ComputerStatus } from "../../src/shared/computer";
import { button, click, mountRoot, stubMatchMedia, typeInto } from "../ui-harness";

const mocks = vi.hoisted(() => ({
  desktops: [] as Array<
    EventTarget & {
      viewOnly: boolean;
      disconnect: ReturnType<typeof vi.fn>;
      sendKey: ReturnType<typeof vi.fn>;
      clipboardPasteFrom: ReturnType<typeof vi.fn>;
    }
  >,
  terminals: [] as Array<{
    write: ReturnType<typeof vi.fn>;
    focus: ReturnType<typeof vi.fn>;
    dispose: ReturnType<typeof vi.fn>;
    reset: ReturnType<typeof vi.fn>;
    paste: ReturnType<typeof vi.fn>;
    type: (data: string) => void;
  }>,
}));
vi.mock("../../src/client-api", async (original) =>
  (await import("../helpers/request-mock")).withRequest(
    await (async (original) => ({
      ...(await original<typeof import("../../src/client-api")>()),
      api: vi.fn(),
      write: vi.fn(),
    }))(original),
  ),
);
vi.mock("@novnc/novnc", () => ({
  default: class extends EventTarget {
    viewOnly = false;
    scaleViewport = false;
    resizeSession = true;
    disconnect = vi.fn();
    focus = vi.fn();
    sendKey = vi.fn();
    clipboardPasteFrom = vi.fn();
    _handleMouseButton = vi.fn();
    _handleMouseMove = vi.fn();
    constructor() {
      super();
      mocks.desktops.push(this);
    }
  },
}));
vi.mock("@xterm/xterm", () => ({
  Terminal: class {
    cols = 80;
    rows = 24;
    write = vi.fn();
    focus = vi.fn();
    dispose = vi.fn();
    reset = vi.fn();
    callback = (_data: string) => {};
    paste = vi.fn((data: string) => this.callback(data));
    type = (data: string) => this.callback(data);
    constructor() {
      mocks.terminals.push(this);
    }
    loadAddon() {}
    open() {}
    onData(callback: (data: string) => void) {
      this.callback = callback;
    }
  },
}));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));

class Socket extends EventTarget {
  static OPEN = 1;
  static instances: Socket[] = [];
  readyState = 0;
  sent: unknown[] = [];
  constructor(public url: string) {
    super();
    Socket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new Event("close"));
  }
  open() {
    this.readyState = 1;
    this.dispatchEvent(new Event("open"));
  }
  receive(data: unknown) {
    this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
  }
}
let status: ComputerStatus;
let container: HTMLDivElement;
let root: Root;
let ticket = 0;
const onClose = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.desktops.splice(0);
  mocks.terminals.splice(0);
  Socket.instances = [];
  ticket = 0;
  vi.stubGlobal("WebSocket", Socket);
  stubMatchMedia(false);
  localStorage.clear();
  status = {
    available: true,
    running: true,
    browserReady: true,
    label: "Family VPS",
    control: { kind: "idle" },
    terminal: { available: true, target: "nicolas@ranch" },
  };
  vi.mocked(api).mockImplementation(async (path) => {
    if (path === "/computer") return status;
    throw new Error("Unexpected request " + path);
  });
  vi.mocked(write).mockImplementation(async (path, body) => {
    if (path === "/computer/desktop")
      return {
        path: `/api/computer/desktop/ws?ticket=desktop-${++ticket}`,
        viewerId: "viewer-1",
        expiresAt: "future",
      };
    if (path === "/computer/terminal")
      return {
        path: `/api/computer/terminal/ws?ticket=terminal-${++ticket}`,
        sessionId: "private-shell",
        target: "nicolas@ranch",
        expiresAt: "future",
      };
    if (path === "/computer/control")
      status = {
        ...status,
        control:
          (body as { action: string }).action === "take"
            ? { kind: "human", mine: true, name: "Nicolas" }
            : { kind: "idle" },
      };
    return status;
  });
  ({ container, root } = mountRoot());
});
async function render(open = true, key = "same-user", initialTab?: "desktop" | "terminal") {
  await act(async () => {
    root.render(
      createElement(ComputerPanel, {
        open,
        onClose,
        key,
        ...(initialTab !== undefined ? { initialTab } : {}),
      }),
    );
  });
}
async function connectedDesktop() {
  await render();
  await act(async () => mocks.desktops.at(-1)!.dispatchEvent(new Event("connect")));
  return mocks.desktops.at(-1)!;
}
async function connectedTerminal() {
  await render();
  await click("Terminal");
  const client = Socket.instances.at(-1)!;
  await act(async () => client.open());
  return client;
}

describe("shared computer", () => {
  it("opens a terminal link directly and attaches the desktop only when visited", async () => {
    history.replaceState(null, "", "/?computer=1&computerTab=terminal");
    try {
      const panel = initialPanel();
      expect(panel).toEqual({ kind: "computer", tab: "terminal" });
      await render(true, "terminal-link", panel?.kind === "computer" ? panel.tab : undefined);
      expect(button("Terminal").getAttribute("aria-selected")).toBe("true");
      expect(document.activeElement).toBe(button("Terminal"));
      expect(Socket.instances).toHaveLength(1);
      expect(mocks.desktops).toHaveLength(0);
      await click("Desktop");
      expect(mocks.desktops).toHaveLength(1);
    } finally {
      history.replaceState(null, "", "/");
    }
  });

  it("uses the remote framebuffer shape and follows resolution changes", async () => {
    await render();
    const canvas = document.createElement("canvas");
    canvas.width = 1600;
    canvas.height = 900;
    await act(async () => {
      container.querySelector(".computer-screen")!.append(canvas);
      mocks.desktops.at(-1)!.dispatchEvent(new Event("connect"));
    });
    const stage = container.querySelector<HTMLElement>(".desktop-stage")!;
    expect(Number(stage.style.getPropertyValue("--desktop-aspect"))).toBe(1600 / 900);
    await act(async () => {
      canvas.height = 1200;
    });
    expect(Number(stage.style.getPropertyValue("--desktop-aspect"))).toBe(1600 / 1200);
  });

  it("provides Unicode desktop text and navigation keys only after takeover and clears text on lost control", async () => {
    const desktop = await connectedDesktop();
    expect(button("Type text").disabled).toBe(true);
    await click("Take over");
    await click("Type text");
    const field = container.querySelector<HTMLTextAreaElement>("#desktop-text-input")!;
    await typeInto(field, "a🌵");
    await act(async () =>
      container
        .querySelector("#desktop-text")!
        .dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })),
    );
    expect(desktop.sendKey.mock.calls.map((call) => call[0])).toEqual([97, 0x0101f335]);
    await click("Enter");
    await click("Tab");
    await click("Backspace");
    expect(desktop.sendKey.mock.calls.slice(-3).map((call) => call[0])).toEqual([
      0xff0d, 0xff09, 0xff08,
    ]);
    await click("Type text");
    await click("Hand back");
    expect(container.querySelector("#desktop-text-input")).toBeNull();
    expect(button("Enter").disabled).toBe(true);
  });
  it("copies the desktop's clipboard to this device and pastes this device's clipboard into the desktop", async () => {
    const clipboard = { writeText: vi.fn(async () => {}), readText: vi.fn(async () => "hi\n") };
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
    const desktop = await connectedDesktop();
    expect(button("Copy to device").disabled).toBe(true);
    expect(button("Paste from device").disabled).toBe(true);
    await click("Take over");
    await click("Copy to device");
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(container.textContent).toContain("Nothing is copied on the desktop yet.");
    await act(async () =>
      desktop.dispatchEvent(new CustomEvent("clipboard", { detail: { text: "from the desktop" } })),
    );
    await click("Copy to device");
    expect(clipboard.writeText).toHaveBeenCalledWith("from the desktop");
    await click("Paste from device");
    expect(desktop.clipboardPasteFrom).toHaveBeenCalledWith("hi\n");
    expect(desktop.sendKey.mock.calls.map((call) => call[0])).toEqual([0x68, 0x69, 0xff0d]);
    // A browser that won't share its clipboard gets the Type text box, which takes a normal paste.
    clipboard.readText.mockRejectedValueOnce(new Error("NotAllowedError"));
    await click("Paste from device");
    expect(container.querySelector("#desktop-text-input")).not.toBeNull();
    expect(container.textContent).toContain("Paste into the box below");
  });
  it("offers touch help, trackpad mode and zoom reset only on a touch screen, and remembers trackpad mode", async () => {
    await connectedDesktop();
    expect(container.querySelector("[aria-label='How to use the desktop']")).toBeNull();
    expect(
      [...container.querySelectorAll("button")].some((item) => item.textContent === "Trackpad"),
    ).toBe(false);
    await render(false);
    stubMatchMedia((query) => query === "(any-pointer: coarse)");
    await render(true, "touch-screen");
    await click("Trackpad");
    expect(button("Trackpad").getAttribute("aria-pressed")).toBe("true");
    expect(localStorage.getItem("computer.trackpad")).toBe("1");
    expect(button("Recenter pointer")).toBeDefined();
    expect(
      [...container.querySelectorAll("button")].some((item) => item.textContent === "Reset zoom"),
    ).toBe(false);
    await act(async () =>
      container.querySelector<HTMLButtonElement>("[aria-label='How to use the desktop']")!.click(),
    );
    const help = container.querySelector<HTMLDialogElement>("dialog.computer-help")!;
    expect(help.open).toBe(true);
    expect(help.querySelector("h2")!.textContent).toBe("Using the computer");
    expect([...help.querySelectorAll("h3")].map((heading) => heading.textContent)).toEqual([
      "Taking control",
      "Touching the screen",
      "Typing and the clipboard",
      "When a pointer is easier",
    ]);
    // Every item draws an icon the web has.
    expect(
      [...help.querySelectorAll("li svg path")].every((path) => !!path.getAttribute("d")),
    ).toBe(true);
    await act(async () =>
      help.querySelector<HTMLButtonElement>("[aria-label='Close help']")!.click(),
    );
    expect(help.open).toBe(false);
    await click("Trackpad");
    expect(localStorage.getItem("computer.trackpad")).toBeNull();
  });
  it("explains a browser recovery fence while keeping the desktop available to watch", async () => {
    status.reason =
      "An interrupted browser action needs recovery before anyone can control the computer.";
    await connectedDesktop();
    expect(container.textContent).toContain(status.reason);
    expect(button("Take over").disabled).toBe(false);
  });
  it("starts watching and only enables desktop input after an explicit successful takeover", async () => {
    const desktop = await connectedDesktop();
    expect(desktop.viewOnly).toBe(true);
    expect(write).not.toHaveBeenCalledWith("/computer/control", expect.anything());
    await click("Take over");
    expect(write).toHaveBeenCalledWith("/computer/control", {
      action: "take",
      viewerId: "viewer-1",
    });
    expect(desktop.viewOnly).toBe(false);
    expect(container.textContent).toContain("Assistants are paused");
    expect(container.querySelector(".desktop-stage")?.classList.contains("is-controlling")).toBe(
      true,
    );
    await click("Hand back");
    expect(desktop.viewOnly).toBe(true);
  });

  it("keeps handback visible in Terminal and follows control changes while the desktop is hidden", async () => {
    const desktop = await connectedDesktop();
    await click("Take over");
    await click("Terminal");
    expect(desktop.viewOnly).toBe(false);
    expect(button("Hand back").closest("[hidden]")).toBeNull();
    expect(container.textContent).toContain("You control the desktop");
    await click("Hand back");
    expect(write).toHaveBeenCalledWith("/computer/control", {
      action: "release",
      viewerId: "viewer-1",
    });
    expect(desktop.viewOnly).toBe(true);
    await click("Desktop");
    await click("Take over");
    await click("Terminal");
    status = { ...status, control: { kind: "human", mine: false, name: "Dana" } };
    await act(async () => window.dispatchEvent(new Event("focus")));
    expect(container.textContent).not.toContain("Hand back");
    expect(desktop.viewOnly).toBe(true);
    await click("Desktop");
    expect(container.textContent).toContain("Dana has control");
  });

  it("reconnects with a fresh ticket in watch mode without replaying a takeover", async () => {
    const desktop = await connectedDesktop();
    await click("Take over");
    await click("Terminal");
    await act(async () => desktop.dispatchEvent(new Event("disconnect")));
    expect(button("Hand back").closest("[hidden]")).toBeNull();
    expect(button("Hand back").disabled).toBe(true);
    expect(desktop.viewOnly).toBe(true);
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    const replacement = mocks.desktops.at(-1)!;
    expect(replacement).not.toBe(desktop);
    expect(replacement.viewOnly).toBe(true);
    expect(
      vi.mocked(write).mock.calls.filter(([path]) => path === "/computer/control"),
    ).toHaveLength(1);
    expect(
      vi
        .mocked(write)
        .mock.calls.filter(([path]) => path === "/computer/desktop")
        .at(-1)?.[1],
    ).toEqual({ viewerId: "viewer-1" });
    await act(async () => replacement.dispatchEvent(new Event("connect")));
    expect(button("Take over").disabled).toBe(false);
    expect(button("Hand back").disabled).toBe(false);
    expect(container.textContent).toContain("Watching your desktop session");
  });

  describe("a hidden or unreachable page", () => {
    let visibility: DocumentVisibilityState;
    const setVisibility = async (next: DocumentVisibilityState) => {
      visibility = next;
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
    };
    const statusReads = () =>
      vi.mocked(api).mock.calls.filter(([path]) => path === "/computer").length;
    beforeEach(() => {
      visibility = "visible";
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => visibility,
      });
    });
    afterEach(() => {
      Reflect.deleteProperty(document, "visibilityState");
    });

    it("disconnects the desktop while hidden and attaches a fresh one when shown", async () => {
      const desktop = await connectedDesktop();
      await setVisibility("hidden");
      expect(desktop.disconnect).toHaveBeenCalled();
      const hiddenTickets = vi.mocked(write).mock.calls.filter(([p]) => p === "/computer/desktop");
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(mocks.desktops).toHaveLength(1);
      expect(vi.mocked(write).mock.calls.filter(([p]) => p === "/computer/desktop")).toHaveLength(
        hiddenTickets.length,
      );
      await setVisibility("visible");
      expect(mocks.desktops).toHaveLength(2);
    });

    it("does not poll the status while hidden and reads it again when shown", async () => {
      await render();
      await setVisibility("hidden");
      const before = statusReads();
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(statusReads()).toBe(before);
      await setVisibility("visible");
      expect(statusReads()).toBe(before + 1);
    });

    it("backs off the status poll while the computer is unreachable", async () => {
      vi.mocked(api).mockRejectedValue(new Error("down"));
      await render();
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      // A flat 3 second poll would read 21 times; backing off reads far fewer.
      expect(statusReads()).toBeLessThan(10);
      expect(container.textContent).toContain("Can't reach the shared computer");
    });

    it("waits for the page to show before retrying a lost desktop", async () => {
      const desktop = await connectedDesktop();
      await act(async () => desktop.dispatchEvent(new Event("disconnect")));
      await setVisibility("hidden");
      await act(async () => vi.advanceTimersByTimeAsync(60_000));
      expect(mocks.desktops).toHaveLength(1);
    });

    it("backs off repeated desktop retries", async () => {
      const desktop = await connectedDesktop();
      await act(async () => desktop.dispatchEvent(new Event("disconnect")));
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      expect(mocks.desktops).toHaveLength(2);
      await act(async () => mocks.desktops.at(-1)!.dispatchEvent(new Event("disconnect")));
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      expect(mocks.desktops, "the second wait is longer").toHaveLength(2);
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      expect(mocks.desktops).toHaveLength(3);
    });

    it("does not leave Take over stuck on a request from a desktop that reconnected", async () => {
      const desktop = await connectedDesktop();
      vi.mocked(write).mockImplementation(async (path) => {
        if (path === "/computer/desktop")
          return {
            path: `/api/computer/desktop/ws?ticket=desktop-${++ticket}`,
            viewerId: "viewer-1",
            expiresAt: "f",
          };
        return new Promise(() => {});
      });
      await click("Take over");
      expect(button("Updating control…").disabled).toBe(true);
      await act(async () => desktop.dispatchEvent(new Event("disconnect")));
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      await act(async () => mocks.desktops.at(-1)!.dispatchEvent(new Event("connect")));
      expect(button("Take over").disabled).toBe(false);
    });
  });

  it("does not enable an old desktop if takeover finishes after its socket disconnects", async () => {
    const desktop = await connectedDesktop();
    let finish!: (value: ComputerStatus) => void;
    vi.mocked(write).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await click("Take over");
    await act(async () => desktop.dispatchEvent(new Event("disconnect")));
    await act(async () => finish({ ...status, control: { kind: "human", mine: true } }));
    expect(desktop.viewOnly).toBe(true);
    expect(container.textContent).not.toContain("You have control");
  });

  it("removes input on lost ownership and says who took over", async () => {
    const desktop = await connectedDesktop();
    await click("Take over");
    status = { ...status, control: { kind: "human", mine: false, name: "Jordan" } };
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(desktop.viewOnly).toBe(true);
    expect(container.textContent).toContain("Jordan has control");
    expect(container.textContent).toContain("Jordan took over. You are watching.");
    expect(container.querySelector(".desktop-stage")?.classList.contains("is-controlling")).toBe(
      false,
    );
    status = { ...status, control: { kind: "idle" } };
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(container.textContent).not.toContain("took over");
  });

  it("takes over from another member only after a second, explicit choice", async () => {
    status = { ...status, control: { kind: "human", mine: false, name: "Jordan" } };
    const desktop = await connectedDesktop();
    const controls = () =>
      vi.mocked(write).mock.calls.filter(([path]) => path === "/computer/control");
    await click("Take over");
    expect(container.textContent).toContain(
      "Jordan has control. Taking over stops their keyboard and mouse.",
    );
    expect(controls()).toEqual([]);
    await click("Keep watching");
    expect(container.textContent).not.toContain("Taking over stops");
    expect(desktop.viewOnly).toBe(true);
    await click("Take over");
    await click("Take over anyway");
    expect(controls()).toEqual([
      ["/computer/control", { action: "take", viewerId: "viewer-1", override: true }],
    ]);
    expect(desktop.viewOnly).toBe(false);
  });

  it("asks before overriding when someone else took control since the last check", async () => {
    const desktop = await connectedDesktop();
    vi.mocked(write).mockImplementationOnce(async () => {
      status = { ...status, control: { kind: "human", mine: false, name: "Jordan" } };
      throw new ApiError("Jordan has control of the computer.", 409, "computer_control_held");
    });
    await click("Take over");
    expect(container.textContent).toContain("Jordan has control. Taking over stops");
    expect(desktop.viewOnly).toBe(true);
    expect(button("Take over anyway").disabled).toBe(false);
  });

  it("stops input when the same person moves control to another screen", async () => {
    const desktop = await connectedDesktop();
    await click("Take over");
    status = { ...status, control: { kind: "human", mine: true, viewerId: "viewer-2" } };
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(desktop.viewOnly).toBe(true);
    expect(container.textContent).toContain("Take over to use it here.");
    expect(button("Hand back").disabled).toBe(false);
    expect(container.textContent).not.toContain("took over");
  });

  it("names the desktop surface for screen readers", async () => {
    await connectedDesktop();
    const surface = container.querySelector(".computer-screen")!;
    expect(surface.getAttribute("role")).toBe("group");
    expect(surface.getAttribute("aria-label")).toBe("Shared desktop. Watching.");
  });

  it("retains the viewer on reopen but resets it after the signed-in identity changes", async () => {
    const desktop = await connectedDesktop();
    await render(false);
    expect(desktop.disconnect).toHaveBeenCalledOnce();
    await render();
    expect(
      vi
        .mocked(write)
        .mock.calls.filter(([path]) => path === "/computer/desktop")
        .at(-1)?.[1],
    ).toEqual({ viewerId: "viewer-1" });
    await render(true, "different-user");
    expect(write).toHaveBeenLastCalledWith("/computer/desktop", { viewerId: undefined });
  });

  it("shows independent terminal availability and supports keyboard-operated tabs", async () => {
    status = { ...status, available: false, reason: "The desktop packages need installing." };
    await render();
    expect(container.textContent).toContain(status.reason);
    expect(write).not.toHaveBeenCalledWith("/computer/desktop", expect.anything());
    const tab = container.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"]')!;
    await act(async () =>
      tab.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true })),
    );
    expect(document.activeElement).toBe(button("Terminal"));
    expect(button("Terminal").getAttribute("aria-selected")).toBe("true");
    expect(container.querySelector('[aria-label="System terminal"]')?.getAttribute("role")).toBe(
      "group",
    );
    expect(Socket.instances).toHaveLength(1);
  });

  it("restores focus to its opener and closes through Escape", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    await render();
    await act(async () =>
      container.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true })),
    );
    expect(onClose).toHaveBeenCalledOnce();
    await render(false);
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("stops automatic retries for expired authentication and offers reconnect", async () => {
    vi.mocked(write).mockImplementation(async (path) => {
      if (path === "/computer/desktop")
        throw new ApiError("Sign in again to use the computer.", 401);
      return status;
    });
    await render();
    const calls = vi
      .mocked(write)
      .mock.calls.filter(([path]) => path === "/computer/desktop").length;
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(
      vi.mocked(write).mock.calls.filter(([path]) => path === "/computer/desktop"),
    ).toHaveLength(calls);
    expect(button("Reconnect")).toBeDefined();
  });
});

describe("system terminal", () => {
  it("pastes text through the terminal emulator without adding Enter", async () => {
    const client = await connectedTerminal();
    await click("Paste text");
    const input = container.querySelector<HTMLTextAreaElement>("#terminal-paste-text")!;
    await typeInto(input, "echo test");
    await click("Send text");
    expect(mocks.terminals.at(-1)!.paste).toHaveBeenCalledWith("echo test");
    expect(client.sent).toContainEqual({ type: "input", data: "echo test" });
    expect(client.sent).not.toContainEqual({ type: "input", data: "echo test\r" });
    expect(container.querySelector("#terminal-paste-text")).toBeNull();
  });

  it("sends typed input and Ctrl+C once, and preserves the server shell on panel close", async () => {
    const client = await connectedTerminal();
    mocks.terminals.at(-1)!.type("pwd\r");
    await click("Ctrl+C");
    expect(client.sent).toContainEqual({ type: "input", data: "pwd\r" });
    expect(client.sent).toContainEqual({ type: "input", data: "\u0003" });
    await act(async () => client.receive({ type: "output", data: "/home/nicolas\r\n" }));
    expect(mocks.terminals.at(-1)!.write).toHaveBeenCalledWith("/home/nicolas\r\n");
    await render(false);
    expect(write).not.toHaveBeenCalledWith("/computer/terminal/end", expect.anything());
    expect(mocks.terminals.at(-1)!.dispose).toHaveBeenCalledOnce();
    expect(client.readyState).toBe(3);
  });

  it("sends a large Unicode paste in bounded messages without losing or splitting characters", async () => {
    const client = await connectedTerminal();
    const text = "a".repeat(16383) + "🌵".repeat(5000);
    mocks.terminals.at(-1)!.type(text);
    const input = client.sent.filter((item) => (item as { type: string }).type === "input") as {
      data: string;
    }[];
    expect(input.length).toBeGreaterThan(1);
    expect(input.map((item) => item.data).join("")).toBe(text);
    for (const message of input) {
      expect(new TextEncoder().encode(message.data).length).toBeLessThanOrEqual(16384);
      expect(message.data).not.toMatch(/[\uD800-\uDBFF]$/);
    }
  });

  it("reattaches with a fresh ticket and discards input typed during disconnection", async () => {
    const client = await connectedTerminal();
    mocks.terminals.at(-1)!.type("first-command\r");
    await act(async () => client.close());
    mocks.terminals.at(-1)!.type("disconnected-command\r");
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    const replacement = Socket.instances.at(-1)!;
    expect(replacement.url).not.toBe(client.url);
    await act(async () => replacement.open());
    expect(replacement.sent).not.toContainEqual(expect.objectContaining({ type: "input" }));
    expect(client.sent).not.toContainEqual({ type: "input", data: "disconnected-command\r" });
    expect(write).not.toHaveBeenCalledWith("/computer/control", expect.anything());
    expect(write).not.toHaveBeenCalledWith("/computer/terminal/end", expect.anything());
  });

  it("keeps its emulator across a reconnect and asks the server for only the output it missed", async () => {
    const stream = "a".repeat(32);
    const client = await connectedTerminal();
    const terminal = mocks.terminals.at(-1)!;
    const asked = (socket: Socket) => {
      const params = new URL(socket.url).searchParams;
      return [params.get("stream"), params.get("offset")];
    };
    expect(asked(client)).toEqual(["new", null]);
    await act(async () => client.receive({ type: "attached", stream, offset: 0, resumed: false }));
    await act(async () => client.receive({ type: "output", data: "🌵 hay\r\n" }));
    await act(async () => client.close());
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    const back = Socket.instances.at(-1)!;
    // The cactus is two UTF-16 code units, as the server counts them.
    expect(asked(back)).toEqual([stream, "8"]);
    expect(mocks.terminals).toHaveLength(1);
    expect(terminal.dispose).not.toHaveBeenCalled();
    await act(async () => back.open());
    await act(async () => back.receive({ type: "attached", stream, offset: 8, resumed: true }));
    await act(async () => back.receive({ type: "output", data: "bales" }));
    // Resumed: the screen and its scrollback stay, and the missed output follows on.
    expect(terminal.reset).not.toHaveBeenCalled();
    expect(terminal.write).toHaveBeenLastCalledWith("bales");

    // The server no longer held that place, so a fresh attachment's redraw replaces the screen.
    await act(async () => back.close());
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    const fresh = Socket.instances.at(-1)!;
    expect(asked(fresh)).toEqual([stream, "13"]);
    await act(async () => fresh.open());
    await act(async () =>
      fresh.receive({ type: "attached", stream: "b".repeat(32), offset: 0, resumed: false }),
    );
    expect(terminal.reset).toHaveBeenCalledOnce();
    // An ended shell is no place to come back to.
    await act(async () => fresh.receive({ type: "exit" }));
    await click("Start terminal");
    expect(asked(Socket.instances.at(-1)!)).toEqual(["new", null]);
    expect(mocks.terminals).toHaveLength(1);
  });

  describe("opened from an assistant's terminal card", () => {
    const open = (terminal: { at: number; command?: string }, key = "card") =>
      act(async () => {
        root.render(
          createElement(ComputerPanel, {
            open: true,
            onClose,
            key,
            terminal,
            initialTab: "terminal",
          }),
        );
      });

    it("offers the suggested command and pastes it only when the person asks, without running it", async () => {
      await open({ at: 1000, command: "sudo systemctl restart ranch" });
      const client = Socket.instances.at(-1)!;
      await act(async () => client.open());
      // The shell may be running a program waiting for one key, so nothing arrives on its own.
      expect(mocks.terminals.at(-1)!.paste).not.toHaveBeenCalled();
      expect(
        client.sent.filter((message) => (message as { type?: string }).type === "input"),
      ).toEqual([]);
      expect(container.querySelector(".terminal-offer code")?.textContent).toBe(
        "sudo systemctl restart ranch",
      );
      await click("Paste at prompt");
      expect(mocks.terminals.at(-1)!.paste).toHaveBeenCalledWith("sudo systemctl restart ranch");
      expect(client.sent).toContainEqual({ type: "input", data: "sudo systemctl restart ranch" });
      expect(client.sent.some((message) => JSON.stringify(message).includes("\\r"))).toBe(false);
      expect(container.querySelector(".terminal-offer")).toBeNull();
    });

    it("does not offer a command with a line break, because a pasted newline would run it", async () => {
      await open({ at: 2000, command: "ls\nrm -rf ~" }, "newline");
      await act(async () => Socket.instances.at(-1)!.open());
      expect(container.querySelector(".terminal-offer")).toBeNull();
      expect(mocks.terminals.at(-1)!.paste).not.toHaveBeenCalled();
    });

    it("moves a panel that is already open on the desktop to the Terminal tab with the command offered", async () => {
      await render(true, "already-open");
      expect(button("Desktop").getAttribute("aria-selected")).toBe("true");
      await act(async () => {
        root.render(
          createElement(ComputerPanel, {
            open: true,
            onClose,
            key: "already-open",
            terminal: { at: 3000, command: "id" },
          }),
        );
      });
      expect(button("Terminal").getAttribute("aria-selected")).toBe("true");
      await act(async () => Socket.instances.at(-1)!.open());
      await click("Dismiss");
      expect(container.querySelector(".terminal-offer")).toBeNull();
      expect(mocks.terminals.at(-1)!.paste).not.toHaveBeenCalled();
    });
  });

  it("keeps both attachments across tabs and never allocates a second shell just to switch tabs", async () => {
    const client = await connectedTerminal();
    const desktop = mocks.desktops.at(-1)!;
    await click("Desktop");
    await click("Terminal");
    expect(Socket.instances).toHaveLength(1);
    expect(client.readyState).toBe(1);
    expect(desktop.disconnect).not.toHaveBeenCalled();
  });

  it("shows an ended shell without automatically restarting it", async () => {
    const client = await connectedTerminal();
    await act(async () => client.receive({ type: "exit" }));
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(Socket.instances).toHaveLength(1);
    expect(container.textContent).toContain("Your shell has ended");
    expect(container.textContent).not.toContain("Closing this panel keeps your shell running.");
    await click("Start terminal");
    expect(Socket.instances).toHaveLength(2);
  });

  it("does not reopen a shell when End shell supersedes a scheduled reconnect", async () => {
    const client = await connectedTerminal();
    await act(async () => client.close());
    await click("End shell");
    await click("End this shell");
    await act(async () => vi.advanceTimersByTimeAsync(6000));
    expect(Socket.instances).toHaveLength(1);
    expect(container.textContent).toContain("Your shell has ended");
  });

  it("requires an explicit shell-ending action and passes its session identity", async () => {
    const client = await connectedTerminal();
    await click("End shell");
    expect(write).not.toHaveBeenCalledWith("/computer/terminal/end", expect.anything());
    expect(container.textContent).toContain("Running commands will stop");
    await click("End this shell");
    expect(
      vi.mocked(write).mock.calls.filter(([path]) => path === "/computer/terminal/end"),
    ).toEqual([["/computer/terminal/end", { sessionId: "private-shell" }]]);
    expect(client.readyState).toBe(3);
    expect(container.textContent).toContain("Your shell has ended");
  });
});

describe("terminal confirmation", () => {
  function withAuth(
    config: { localDevAuth: boolean; googleClientId?: string },
    userId = "google-one",
  ) {
    const fallback = vi.mocked(api).getMockImplementation()!;
    vi.mocked(api).mockImplementation(async (path, init) => {
      if (path === "/auth/config") return config;
      if (path === "/bootstrap") return { user: { id: userId } };
      return fallback(path, init);
    });
  }
  const ticketRequests = () =>
    vi.mocked(write).mock.calls.filter(([path]) => path === "/computer/terminal").length;

  it("asks for a fresh Google sign-in before the first shell and opens it after confirming", async () => {
    status.terminal = { ...status.terminal, confirmationRequired: true };
    withAuth({ localDevAuth: false, googleClientId: "household-client" });
    let respond!: (result: { credential: string }) => void;
    const initialize = vi.fn((options: { callback: typeof respond }) => {
      respond = options.callback;
    });
    const renderButton = vi.fn((element: HTMLElement) => {
      element.textContent = "Sign in with Google";
    });
    vi.stubGlobal("google", { accounts: { id: { initialize, renderButton } } });
    await render();
    await click("Terminal");
    expect(container.textContent).toContain("Confirm it's you");
    expect(ticketRequests()).toBe(0);
    expect(initialize).toHaveBeenCalledWith(
      expect.objectContaining({ client_id: "household-client" }),
    );
    expect(container.querySelector("dialog")!.contains(renderButton.mock.calls[0]![0])).toBe(true);
    await act(async () => respond({ credential: "fresh-token" }));
    expect(write).toHaveBeenCalledWith("/auth/confirm", { credential: "fresh-token" });
    expect(container.textContent).not.toContain("Confirm it's you");
    expect(ticketRequests()).toBe(1);
    expect(Socket.instances).toHaveLength(1);
  });

  it("keeps an open shell past the confirmation window and asks again only for a new attachment", async () => {
    withAuth({ localDevAuth: true }, "local-one");
    const client = await connectedTerminal();
    status = { ...status, terminal: { ...status.terminal, confirmationRequired: true } };
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(client.readyState).toBe(1);
    expect(container.textContent).not.toContain("Confirm it's you");
    const fallback = vi.mocked(write).getMockImplementation()!;
    vi.mocked(write).mockImplementation(async (path, body, method, init) =>
      path === "/computer/terminal"
        ? Promise.reject(
            new ApiError(
              "Confirm it's you to open the terminal.",
              401,
              "reauthentication_required",
            ),
          )
        : fallback(path, body, method, init),
    );
    await act(async () => client.close());
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(container.textContent).toContain("Confirm it's you");
    vi.mocked(write).mockImplementation(fallback);
    await click("Confirm local member one");
    expect(write).toHaveBeenCalledWith("/auth/confirm", { member: "one" });
    expect(Socket.instances).toHaveLength(2);
  });

  it("finishes confirming under development Strict Mode effect replays", async () => {
    status.terminal = { ...status.terminal, confirmationRequired: true };
    withAuth({ localDevAuth: true }, "local-one");
    await act(async () => {
      root.render(
        createElement(
          StrictMode,
          null,
          createElement(ComputerPanel, { open: true, onClose, key: "same-user" }),
        ),
      );
    });
    await click("Terminal");
    expect(container.textContent).toContain("Confirm it's you");
    await click("Confirm local member one");
    expect(write).toHaveBeenCalledWith("/auth/confirm", { member: "one" });
    expect(container.textContent).not.toContain("Confirm it's you");
    // Strict Mode replays the terminal's attach effect, so only its outcome is stable here.
    expect(ticketRequests()).toBeGreaterThan(0);
  });

  it("explains that the shell is limited to administrators without requesting a ticket", async () => {
    status.terminal = {
      available: false,
      target: "",
      reason: "The system terminal is limited to household administrators.",
    };
    await render();
    await click("Terminal");
    expect(container.querySelector("#computer-terminal")!.textContent).toContain(
      "Terminal unavailable",
    );
    expect(container.textContent).toContain("limited to household administrators");
    expect(ticketRequests()).toBe(0);
    expect(mocks.desktops).toHaveLength(1);
  });

  it("counts error followed by close as a single retry with the first failure message", async () => {
    const client = await connectedTerminal();
    await act(async () => {
      client.dispatchEvent(new Event("error"));
      client.close();
    });
    expect(container.textContent).toContain(
      "Can't reach the terminal. Reconnecting to your shell.",
    );
    expect(Socket.instances).toHaveLength(1);
    // A single RETRY_DELAY (2500 ms) must reconnect; double-counting would wait 5000 ms.
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(Socket.instances).toHaveLength(2);
  });

  it("keeps the desktop securityfailure message and single retry delay when disconnect follows", async () => {
    const desktop = await connectedDesktop();
    await act(async () => {
      desktop.dispatchEvent(new Event("securityfailure"));
      desktop.dispatchEvent(new Event("disconnect"));
    });
    expect(container.textContent).toContain(
      "The desktop connection was rejected. Reconnecting in watch mode.",
    );
    expect(mocks.desktops).toHaveLength(1);
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(mocks.desktops).toHaveLength(2);
  });
});

describe("ComputerPeek visibility", () => {
  let visibility: DocumentVisibilityState;
  const setVisibility = async (next: DocumentVisibilityState) => {
    visibility = next;
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
  };
  beforeEach(() => {
    visibility = "visible";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
  });
  afterEach(() => {
    Reflect.deleteProperty(document, "visibilityState");
  });

  it("disconnects on hide without showing reconnect and requests one new ticket on show", async () => {
    await act(async () => {
      root.render(createElement(ComputerPeek, { name: "Ranch Hand" }));
    });
    expect(mocks.desktops).toHaveLength(1);
    const first = mocks.desktops[0];
    // Simulate real noVNC firing disconnect synchronously inside disconnect().
    first!.disconnect.mockImplementation(() => first!.dispatchEvent(new Event("disconnect")));
    await act(async () => first!.dispatchEvent(new Event("connect")));
    expect(container.querySelector(".computer-peek")?.getAttribute("data-state")).toBe("live");

    const desktopTickets = () =>
      vi.mocked(write).mock.calls.filter(([path]) => path === "/computer/desktop").length;
    expect(desktopTickets()).toBe(1);

    await setVisibility("hidden");
    expect(first!.disconnect).toHaveBeenCalledTimes(1);
    expect(container.textContent).not.toContain("Reconnect desktop preview");
    expect(desktopTickets()).toBe(1);

    await setVisibility("visible");
    expect(desktopTickets()).toBe(2);
    expect(mocks.desktops).toHaveLength(2);
    expect(container.textContent).not.toContain("Reconnect desktop preview");
  });
});

describe("ComputerPeek restore and reconnect pill", () => {
  it("renders a restore pill when dismissed and a reconnect pill when disconnected, and reattaches on click", async () => {
    let ticket = 0;
    vi.mocked(write).mockImplementation(async () => ({
      path: `/api/computer/desktop/ws?ticket=peek-${++ticket}`,
      expiresAt: "future",
    }));
    const mount = mountRoot();
    await mount.render(createElement(ComputerPeek, { name: "Ranch hand" }));
    expect(mocks.desktops).toHaveLength(1);
    await act(async () => mocks.desktops[0]!.dispatchEvent(new Event("connect")));
    expect(mount.container.querySelector(".computer-peek-screen")).not.toBeNull();

    // Dismissing hides the live screen, disconnects VNC, and shows "Show live desktop" pill.
    await act(async () =>
      mount.container.querySelector<HTMLButtonElement>(".computer-peek-close")!.click(),
    );
    expect(mocks.desktops[0]!.disconnect).toHaveBeenCalledOnce();
    const restorePill = mount.container.querySelector<HTMLButtonElement>(".computer-peek-restore")!;
    expect(restorePill).not.toBeNull();
    expect(restorePill.textContent).toContain("Show live desktop");

    // Clicking the restore pill reconnects.
    await act(async () => restorePill.click());
    expect(mocks.desktops).toHaveLength(2);
    await act(async () => mocks.desktops[1]!.dispatchEvent(new Event("connect")));
    expect(mount.container.querySelector(".computer-peek-screen")).not.toBeNull();

    // Disconnecting shows "Reconnect desktop preview" pill.
    await act(async () => mocks.desktops[1]!.dispatchEvent(new Event("disconnect")));
    const reconnectPill =
      mount.container.querySelector<HTMLButtonElement>(".computer-peek-restore")!;
    expect(reconnectPill).not.toBeNull();
    expect(reconnectPill.textContent).toContain("Reconnect desktop preview");

    // Clicking reconnect establishes a fresh connection.
    await act(async () => reconnectPill.click());
    expect(mocks.desktops).toHaveLength(3);
  });
});

it("matches computer and browser tools with and without MCP prefixes", () => {
  expect(usesComputer("computer_use")).toBe(true);
  expect(usesComputer("computer_click")).toBe(true);
  expect(usesComputer("browser_navigate")).toBe(true);
  expect(usesComputer("mcp__computer__computer_screenshot")).toBe(true);
  expect(usesComputer("wildbots:browser_click")).toBe(true);
  expect(usesComputer("file_read")).toBe(false);
  expect(usesComputer("web_search")).toBe(false);
  expect(usesComputer(undefined)).toBe(false);
});
