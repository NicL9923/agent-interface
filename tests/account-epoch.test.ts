// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authEpochKey, brainDumpKey } from "../src/app/storage";

const NOW = Date.UTC(2026, 10, 10, 15);
type Epoch = typeof import("../src/app/account-epoch");
const settled = (fields: object, id = "settled") => JSON.stringify({ id, at: NOW, ...fields });

/** A tab, with its own copy of the module, opened while storage holds `record`. */
async function openWith(record: string | null): Promise<Epoch> {
  if (record === null) localStorage.removeItem(authEpochKey);
  else localStorage.setItem(authEpochKey, record);
  vi.resetModules();
  return import("../src/app/account-epoch");
}
/** Another tab writes `record`, and this tab's App asks what to draw for it. */
function another(epoch: Epoch, record: string | null) {
  if (record === null) localStorage.removeItem(authEpochKey);
  else localStorage.setItem(authEpochKey, record);
  return epoch.accountStart();
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  localStorage.clear();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("a page that shows member one", () => {
  async function showingOne() {
    const epoch = await openWith(settled({ user: "one" }, "earlier"));
    epoch.accountStart();
    expect(epoch.accountNamed("one", undefined)).toBe(true);
    return epoch;
  }

  it.each([
    {
      name: "a settled record of member two",
      record: settled({ user: "two" }),
    },
    { name: "a settled record that names no account", record: settled({}) },
    { name: "storage cleared", record: null },
  ])("drops the address for $name", async ({ record }) => {
    const epoch = await showingOne();
    expect(another(epoch, record)).toEqual({ start: "bootstrap", leftAccount: true });
  });

  it("invokes onAccountEnd hooks when another tab changes the account", async () => {
    const epoch = await showingOne();
    const cleaned = vi.fn();
    epoch.onAccountEnd(cleaned);
    localStorage.setItem(authEpochKey, settled({ user: "two" }, "other-tab"));
    epoch.checkAccount();
    expect(cleaned).toHaveBeenCalledTimes(1);
  });
});

describe("a bootstrap that names an account, for a page that opened under a record", () => {
  it("clears notes when only the previous bootstrap identifies the departed member", async () => {
    const epoch = await openWith(settled({}));
    epoch.accountStart();
    const key = brainDumpKey("one", "sage");
    sessionStorage.setItem(key, "Unsent note");
    try {
      expect(epoch.accountNamed("two", "one")).toBe(false);
      expect(sessionStorage.getItem(key)).toBeNull();
    } finally {
      sessionStorage.removeItem(key);
    }
  });

  it.each([
    { name: "the account the record named", record: settled({ user: "one" }), named: "one" },
    { name: "an account when the record named none", record: settled({}), named: "two" },
    {
      name: "an account after a sign-out, as when the sign-in's record was never written",
      record: settled({ signedOut: true, user: "one" }),
      named: "two",
    },
    { name: "an account when there is no record", record: null, named: "two" },
  ])(
    "uses the answer for $name, and the address stays that account's",
    async ({ record, named }) => {
      const epoch = await openWith(record);
      epoch.accountStart();
      expect(epoch.accountNamed(named, undefined)).toBe(true);
      expect(JSON.parse(localStorage.getItem(authEpochKey)!)).toMatchObject({ user: named });
      expect(another(epoch, settled({ user: named }, "put back"))).toEqual({
        start: "bootstrap",
        leftAccount: false,
      });
      expect(another(epoch, settled({ user: "other" }, "another"))).toEqual({
        start: "bootstrap",
        leftAccount: true,
      });
    },
  );

  it("ends the generation for another account than the record named, and resets the address before that account draws", async () => {
    const epoch = await openWith(settled({ user: "one" }));
    epoch.accountStart();
    expect(epoch.accountNamed("two", undefined)).toBe(false);
    expect(JSON.parse(localStorage.getItem(authEpochKey)!)).toMatchObject({ user: "two" });
    expect(epoch.accountStart()).toEqual({ start: "bootstrap", leftAccount: true });
    expect(epoch.accountNamed("two", undefined)).toBe(true);
    expect(another(epoch, settled({ user: "two" }, "put back"))).toEqual({
      start: "bootstrap",
      leftAccount: false,
    });
  });

  it("does the same when storage refuses the write, from the record this tab keeps in memory", async () => {
    const epoch = await openWith(settled({ user: "one" }));
    epoch.accountStart();
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new DOMException("The quota has been exceeded.", "QuotaExceededError");
    });
    try {
      expect(epoch.accountNamed("two", undefined)).toBe(false);
      expect(epoch.accountStart()).toEqual({ start: "bootstrap", leftAccount: true });
      expect(epoch.accountNamed("two", undefined)).toBe(true);
    } finally {
      write.mockRestore();
    }
  });
});
