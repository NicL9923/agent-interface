import Fastify from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CONFIG_ENV_SPECS } from "../../src/server/config.js";
import { loggerOptions } from "../../src/server/logging.js";
import { Store } from "../../src/server/store.js";

const serverKeys = CONFIG_ENV_SPECS.filter((spec) => "secret" in spec).map((spec) => spec.key);
// A quote and a backslash, so the JSON-escaped form that reaches logs differs from the raw one.
const synthetic = (key: string) => `synthetic"${key}\\value`;

describe("configured server secrets", () => {
  const stores: Store[] = [];
  afterEach(() => {
    for (const store of stores.splice(0)) store.close();
    vi.unstubAllEnvs();
  });

  function newStore() {
    for (const key of serverKeys) vi.stubEnv(key, synthetic(key));
    const store = new Store(":memory:");
    stores.push(store);
    return store;
  }

  it.each(serverKeys)("removes %s from transcript and tool output", (key) => {
    const { secrets } = newStore();
    const secret = synthetic(key);
    const toolOutput = JSON.stringify({ env: `${key}=${secret}` });

    expect(secrets.redactForBot("bot", `value: ${secret}.`)).toBe("value: [REDACTED].");
    expect(secrets.redactForBot("bot", toolOutput)).not.toContain("synthetic");
    expect(secrets.redactStreamForBot("bot", `value: ${secret}.`)).toBe("value: [REDACTED].");
  });

  it("holds back the start of a server secret while text is still streaming", () => {
    const stream = newStore().secrets.streamRedactor("bot");
    const secret = synthetic("MAC_LINK_KEY");

    expect(stream(`key: ${secret.slice(0, 12)}`)).toBe("key: ");
    expect(stream(`key: ${secret} done`)).toBe("key: [REDACTED] done");
  });

  it("leaves text alone when a configured value is too short to be a credential", () => {
    vi.stubEnv("MAC_LINK_KEY", "off");
    const store = new Store(":memory:");
    stores.push(store);

    expect(store.secrets.redactForBot("bot", "turn it off")).toBe("turn it off");
  });

  it("removes server secrets from every log line", async () => {
    newStore();
    const lines: string[] = [];
    const app = Fastify(loggerOptions("info", { write: (line) => void lines.push(line) }));
    const secret = synthetic("VAPID_PRIVATE_KEY");

    app.log.info({ detail: { failure: `push rejected ${secret}` } }, `upstream said ${secret}`);
    app.log.child({ operation: "child" }).warn(new Error(secret));
    await app.close();

    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toContain("synthetic");
      expect(line).toContain("[REDACTED]");
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});
