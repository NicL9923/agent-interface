// @vitest-environment jsdom
import { expect, it } from "vitest";
import { copyAllowed, offlineCopy, offlineSize } from "../../src/app/offline-copies";
import {
  accountNamed,
  accountRefused,
  accountStart,
  offlineOwner,
  rememberChats,
  rememberSignIn,
} from "../../src/app/account-epoch";
const owner = { session: "first", user: "alice", bots: ["ranch"], until: Date.UTC(2030, 0, 1) };
it("keeps visible messages and file names without tool data, session authority or live text", () => {
  const copy = offlineCopy(owner, "ranch", "Ranch", [
    {
      id: "a",
      text: "Report",
      role: "assistant",
      reasoning: "private",
      files: [
        { id: "report", name: "Report.pdf", mime: "application/pdf", url: "/api/files/report" },
      ],
    },
    { id: "tool", text: "tool body", role: "tool" },
    { id: "partial-inflight", text: "in progress", role: "assistant" },
    {
      id: "internal",
      text: "internal",
      role: "assistant",
      origin: { kind: "subagent", visibility: "activity" },
    },
  ]);
  expect(copy.messages).toEqual([
    { id: "a", text: "Report", by: "Ranch", files: [{ id: "report", name: "Report.pdf" }] },
  ]);
  const before = offlineSize([copy]);
  copy.files.set("report", new Blob(["report bytes"]));
  expect(offlineSize([copy])).toBe(before + 12);
  expect(() =>
    offlineCopy(owner, "ranch", "Ranch", [
      { id: "a", text: "x".repeat(2 * 1024 * 1024), role: "user" },
    ]),
  ).toThrow(/2 MB/);
});
it("drops a snapshot at expiry, after changing sessions, and after a confirmed departure", () => {
  const now = owner.until - 100;
  const copy = offlineCopy(owner, "ranch", "Ranch", [], now);
  expect(copyAllowed(copy, owner, now + 99)).toBe(true);
  expect(copyAllowed(copy, owner, now + 100)).toBe(false);
  for (const current of [
    null,
    { ...owner, bots: [] },
    { ...owner, session: "next" },
    { ...owner, user: "bob" },
  ]) {
    expect(copyAllowed(copy, current, now)).toBe(false);
  }
});
it("fences browser copies when the active roster, sign-in or account changes", () => {
  accountStart();
  rememberSignIn();
  accountNamed("alice", undefined);
  rememberChats("alice", ["ranch"]);
  const active = offlineOwner()!;
  const copy = offlineCopy(active, "ranch", "Ranch", []);
  expect(copyAllowed(copy, active)).toBe(true);
  rememberChats("alice", []);
  expect(copyAllowed(copy, offlineOwner())).toBe(false);
  accountRefused(true);
  expect(offlineOwner()).toBeNull();
});
