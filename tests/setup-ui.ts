import { createHash } from "node:crypto";
import { afterAll, afterEach, beforeEach, vi } from "vitest";
import { recordActWarning, takeActWarnings } from "./act-guard";
import { takeHeartbeats, takeUnconfiguredClientApiCalls } from "./helpers/request-mock";
import { browserLocks } from "./helpers/web-locks";

// Only files that run in jsdom have a document; server tests skip all of this.
if (typeof document !== "undefined") {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  // The menu library reads the platform once, as it loads, and files in a worker share that one copy. Loading it here as a Mac keeps the
  // answer the same whichever file runs first. A Mac is the only place where releasing the right button over an item picks it.
  const platformKey = Symbol.for("agent-interface.test.menuPlatform");
  if (!Reflect.get(globalThis, platformKey)) {
    Reflect.set(globalThis, platformKey, true);
    Object.defineProperty(navigator, "platform", { configurable: true, value: "MacIntel" });
    await import("@base-ui/react/context-menu");
    // jsdom's own value sits on the prototype.
    Reflect.deleteProperty(navigator, "platform");
  }
  // jsdom has no native modal dialogs; writable so tests that replace them directly can still assign.
  for (const [name, open] of [
    ["showModal", true],
    ["close", false],
  ] as const) {
    Object.defineProperty(HTMLDialogElement.prototype, name, {
      configurable: true,
      writable: true,
      value(this: HTMLDialogElement) {
        this.open = open;
      },
    });
  }
  // jsdom has no canvas. Its getContext already returns null, but logs "Not implemented" each
  // time; this returns the same null quietly. Tests that need a context still stub their own.
  HTMLCanvasElement.prototype.getContext = (() =>
    null) as typeof HTMLCanvasElement.prototype.getContext;
  // crypto.subtle.digest runs on Node's thread pool and settles in real time, outside the pinned clock and outside what act() and advance()
  // flush, so under load a digest lands after the test's next step: a form's Send was still disabled for its receipt lookup, and a
  // retry's request had not been sent. The same SHA-2 digest from node:crypto settles at once, in a microtask act() already flushes.
  // Anything else goes to the real implementation.
  const digestNames: Record<string, string> = {
    "SHA-1": "sha1",
    "SHA-256": "sha256",
    "SHA-384": "sha384",
    "SHA-512": "sha512",
  };
  const digestKey = Symbol.for("agent-interface.test.originalDigest");
  const realDigest = (Reflect.get(crypto.subtle, digestKey) ||
    crypto.subtle.digest.bind(crypto.subtle)) as SubtleCrypto["digest"];
  Reflect.set(crypto.subtle, digestKey, realDigest);
  Object.defineProperty(crypto.subtle, "digest", {
    configurable: true,
    writable: true,
    value: async (algorithm: AlgorithmIdentifier, data: BufferSource) => {
      const name =
        digestNames[(typeof algorithm === "string" ? algorithm : algorithm.name).toUpperCase()];
      // Web Crypto rejects data that is neither a view nor an ArrayBuffer; the real call keeps that refusal.
      const buffer = Object.prototype.toString.call(data) === "[object ArrayBuffer]";
      if (!name || !(ArrayBuffer.isView(data) || buffer)) return realDigest(algorithm, data);
      const bytes = ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data as ArrayBuffer);
      const digest = createHash(name).update(bytes).digest();
      return digest.buffer.slice(digest.byteOffset, digest.byteOffset + digest.byteLength);
    },
  });
  // jsdom has no SVG path geometry or media queries, which the real Avatar reads on every render. These stand in for the browser, so no
  // test replaces the Avatar itself: a path is 100 units long and a point at a distance lies at x = distance. Nothing asserts a pose's
  // geometry here; tests/avatar-motion.test.ts covers the rig. Only reduced motion matches: an animating Avatar draws a frame every 16 ms
  // of virtual time, which costs a test most of a second and is what no UI test looks at, so avatars stay still unless a test asks for motion.
  Object.assign(SVGElement.prototype, {
    getTotalLength: () => 100,
    getPointAtLength: (distance: number) => ({ x: distance, y: 0 }),
  });
  if (!window.matchMedia) {
    window.matchMedia = ((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)",
      media: query,
      addEventListener() {},
      removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
  }
  // A test's own console mock would otherwise swallow React's act warnings; see tests/act-guard.ts.
  const errorKey = Symbol.for("agent-interface.test.originalConsoleError");
  const logError = (Reflect.get(console, errorKey) || console.error) as typeof console.error;
  Reflect.set(console, errorKey, logError);
  console.error = (...args: unknown[]) => {
    if (!recordActWarning(args)) logError.apply(console, args);
  };
  beforeEach(() => {
    takeActWarnings();
    takeUnconfiguredClientApiCalls();
    // Modern secure browsers expose Web Locks. Unsupported-browser cases explicitly remove this I/O boundary.
    Object.defineProperty(navigator, "locks", { configurable: true, value: browserLocks() });
  });
  // Snapshot descriptors that individual tests overwrite via Object.defineProperty (often without
  // writable: true or without teardown) so later files in a shared worker see a clean jsdom surface.
  const snapshotKey = Symbol.for("agent-interface.test.domSnapshots");
  type DescriptorTarget = [object, PropertyKey];
  type Snapshot = [object, PropertyKey, PropertyDescriptor | undefined];
  const targets: DescriptorTarget[] = [
    [HTMLDialogElement.prototype, "showModal"],
    [HTMLDialogElement.prototype, "close"],
    [HTMLElement.prototype, "scrollIntoView"],
    [Element.prototype, "scrollIntoView"],
    [URL, "createObjectURL"],
    [URL, "revokeObjectURL"],
    [window, "innerWidth"],
    [window, "innerHeight"],
    [window, "google"],
    [document.documentElement, "clientWidth"],
    [document.documentElement, "clientHeight"],
    [navigator, "serviceWorker"],
    [navigator, "setAppBadge"],
    [navigator, "clearAppBadge"],
    [navigator, "onLine"],
    [navigator, "mediaDevices"],
    [navigator, "clipboard"],
    [document, "visibilityState"],
  ];
  const snapshots: Snapshot[] =
    (Reflect.get(globalThis, snapshotKey) as Snapshot[] | undefined) ??
    targets.map(([target, key]) => [target, key, Object.getOwnPropertyDescriptor(target, key)]);
  Reflect.set(globalThis, snapshotKey, snapshots);

  const { unmountAll } = await import("./ui-harness");
  afterEach(async () => {
    await unmountAll();
    document.body.replaceChildren();
    document.head.replaceChildren();
    for (const attr of [...document.documentElement.attributes])
      document.documentElement.removeAttribute(attr.name);
    localStorage.clear();
    sessionStorage.clear();
    // Removing a focused node while fake timers are active starts jsdom's 16ms
    // rendering-update interval on the fake clock. Flushing one frame before
    // restoring real timers lets jsdom clear its internal interval handle; without
    // this, vi.useRealTimers() discards the fake timer while jsdom keeps the dead
    // handle, permanently stalling requestAnimationFrame for later files in the worker.
    if (vi.isFakeTimers()) vi.advanceTimersByTime(20);
    vi.useRealTimers();
    // A bare console.error mock that is still in place swallowed what it was given; read it before restoring.
    const errorLog = console.error;
    if (vi.isMockFunction(errorLog)) for (const args of errorLog.mock.calls) recordActWarning(args);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, "locks");
    // Drain any suppressed heartbeat writes (including unmount reports) so they never leak across tests.
    takeHeartbeats();
    // Last, so that updates from unmounting count too.
    const unconfigured = takeUnconfiguredClientApiCalls();
    const found = takeActWarnings();
    const problems: string[] = [];
    if (unconfigured.length)
      problems.push(
        `Test hit ${unconfigured.length} unconfigured client-api route(s):\n${unconfigured.join("\n")}`,
      );
    if (found.length)
      problems.push(
        `React reported ${found.length} act() problem(s). Await every act(), wrap async work in it, and never nest acts:\n${found.join("\n")}`,
      );
    if (problems.length) throw new Error(problems.join("\n\n"));
  });
  // File-scoped prototype and navigator patches installed in beforeAll or at module top level must
  // survive every test in the file, then reset cleanly before the next file runs in the same worker.
  afterAll(() => {
    for (const [target, key, descriptor] of snapshots) {
      if (descriptor) Object.defineProperty(target, key, descriptor);
      else Reflect.deleteProperty(target, key);
    }
    window.history.replaceState(null, "", "/");
  });
} else {
  afterEach(() => {
    takeHeartbeats();
    takeUnconfiguredClientApiCalls();
  });
}
