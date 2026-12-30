import { describe, expect, it } from "vitest";
import { resolvePosixUser } from "../../src/server/posix-user.js";

describe("resolvePosixUser", () => {
  it("recovers real username and shell from /etc/passwd when Bun os.userInfo returns unknown", () => {
    const resolved = resolvePosixUser({
      info: () => ({
        username: "unknown",
        homedir: "/home/nicolas",
        shell: "unknown",
        uid: 1001,
      }),
      uid: () => 1001,
      passwd: (uid) =>
        uid === 1001
          ? { username: "nicolas", homedir: "/home/nicolas", shell: "/bin/bash" }
          : undefined,
      checkShell: (candidate) => candidate === "/bin/bash" || candidate === "/bin/sh",
    });
    expect(resolved).toEqual({
      username: "nicolas",
      homedir: "/home/nicolas",
      shell: "/bin/bash",
    });
  });

  it("falls back to an executable POSIX shell if passwd shell is missing or non-executable", () => {
    const resolved = resolvePosixUser({
      info: () => ({
        username: "unknown",
        homedir: "unknown",
        shell: "unknown",
        uid: 1002,
      }),
      uid: () => 1002,
      passwd: () => ({ username: "member", homedir: "/home/member", shell: "/usr/sbin/nologin" }),
      checkShell: (candidate) => candidate === "/bin/bash",
    });
    expect(resolved).toEqual({
      username: "member",
      homedir: "/home/member",
      shell: "/bin/bash",
    });
  });
});
