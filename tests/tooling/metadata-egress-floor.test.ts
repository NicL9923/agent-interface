/** Tests for .agents/tools/metadata-egress-floor.mjs using a temporary root and stubbed commands. */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM tool script without .d.ts
import * as floor from "../../.agents/tools/metadata-egress-floor.mjs";

function makeFakeSystem(root: string) {
  const base = new floor.System(root);
  const calls: string[][] = [];
  const state = { nftEnabled: "disabled", tablePresent: true };
  const fake = Object.assign(base, {
    calls,
    requireRoot() {},
    nft() {
      return "/usr/sbin/nft";
    },
    run(argv: string[]) {
      calls.push(argv);
      if (argv[0] === "systemctl" && argv[1] === "is-enabled" && argv[2] === "nftables.service") {
        return { returncode: 0, stdout: `${state.nftEnabled}\n`, stderr: "" };
      }
      if (argv[0] === "/usr/sbin/nft" && argv[1] === "list") {
        return { returncode: state.tablePresent ? 0 : 1, stdout: "", stderr: "" };
      }
      return { returncode: 0, stdout: "", stderr: "" };
    },
  });
  return fake as {
    read: (p: string) => string | null;
    write: (p: string, text: string, mode?: number) => boolean;
    remove: (p: string) => boolean;
    path: (p: string) => string;
    run: (argv: string[]) => { returncode: number; stdout: string; stderr: string };
    calls: string[][];
  };
}

describe("metadata-egress-floor.mjs", () => {
  it("refuses root uid 0 and non-positive uids", () => {
    expect(() => floor.rules(0)).toThrow("non-root uid");
    expect(() => floor.rules(-1)).toThrow("non-root uid");
  });

  it("adds and removes marked includes in nftables.conf safely", () => {
    const base = "#!/usr/sbin/nft -f\nflush ruleset\n";
    const withInc = floor.withInclude(base);
    expect(withInc).toContain(`include "${floor.RULES}"`);
    expect(floor.withInclude(withInc)).toBe(withInc);
    expect(floor.withoutInclude(withInc)).toBe(base);
    expect(floor.markerProblem(`${floor.BEGIN_LINE}\n`)).toContain("1 BEGIN and 0 END");
  });

  it("normalizes and verifies live nft JSON rules", () => {
    const uid = 1001;
    const valid = JSON.stringify({
      nftables: [
        { chain: { name: "output", type: "filter", hook: "output", prio: 0, policy: "accept" } },
        {
          rule: {
            expr: [
              { match: { op: "==", left: { meta: { key: "skuid" } }, right: uid } },
              {
                match: {
                  op: "==",
                  left: { payload: { protocol: "ip", field: "daddr" } },
                  right: floor.METADATA_V4,
                },
              },
              { match: { op: "==", left: { meta: { key: "l4proto" } }, right: "tcp" } },
              { reject: { type: "tcp reset" } },
            ],
          },
        },
        {
          rule: {
            expr: [
              { match: { op: "==", left: { meta: { key: "skuid" } }, right: uid } },
              {
                match: {
                  op: "==",
                  left: { payload: { protocol: "ip", field: "daddr" } },
                  right: floor.METADATA_V4,
                },
              },
              { reject: { type: "icmpx", expr: "admin-prohibited" } },
            ],
          },
        },
        {
          rule: {
            expr: [
              { match: { op: "==", left: { meta: { key: "skuid" } }, right: uid } },
              {
                match: {
                  op: "==",
                  left: { payload: { protocol: "ip6", field: "daddr" } },
                  right: floor.METADATA_V6,
                },
              },
              { match: { op: "==", left: { meta: { key: "l4proto" } }, right: 6 } },
              { reject: { type: "tcp reset" } },
            ],
          },
        },
        {
          rule: {
            expr: [
              { match: { op: "==", left: { meta: { key: "skuid" } }, right: "nicolas" } },
              {
                match: {
                  op: "==",
                  left: { payload: { protocol: "ip6", field: "daddr" } },
                  right: floor.METADATA_V6,
                },
              },
              { reject: { type: "icmpx", expr: "admin-prohibited" } },
            ],
          },
        },
      ],
    });
    expect(floor.liveRuleProblems(valid, uid, "nicolas")).toEqual([]);
    expect(floor.liveRuleProblems("{bad", uid, "nicolas")).toEqual([
      "The live table could not be listed as nft JSON.",
    ]);
  });

  it("covers the subordinate uids of the service user and every assistant account", () => {
    const root = mkdtempSync(join(tmpdir(), "egress-floor-"));
    try {
      const sys = makeFakeSystem(root);
      const run = sys.run;
      sys.run = (argv) => {
        const found = (stdout: string) => ({ returncode: 0, stdout, stderr: "" });
        if (argv[0] === "getent" && argv[1] === "group")
          return found("wildbots-agents:x:900:wb-one\n");
        if (argv[0] === "getent") return found("wb-one:x:1002:1002::/home/wb-one:/bin/bash\n");
        return run(argv);
      };
      // Accounts are listed by name or by uid. The last two are nobody the floor covers.
      sys.write(
        "/etc/subuid",
        "nicolas:100000:65536\n1002:165536:65536\nwb-one:300000:1\nother:400000:65536\n# x\n",
      );
      floor.install(sys, "nicolas", 1001);

      const text = sys.read(floor.RULES)!;
      const covered = [...text.matchAll(/meta skuid (\S+) ip daddr \S+ reject/g)].map((m) => m[1]);
      expect(covered).toEqual(["1001", "1002", "100000-165535", "165536-231071", "300000"]);
      expect(floor.installedUid(text)).toBe(1001);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports a live table that leaves out a subordinate uid range", () => {
    const listing = (specs: unknown[]) =>
      JSON.stringify({
        nftables: [
          { chain: { name: "output", type: "filter", hook: "output", prio: 0, policy: "accept" } },
          ...specs.flatMap((right) =>
            [
              ["ip", floor.METADATA_V4],
              ["ip6", floor.METADATA_V6],
            ].flatMap(([protocol, address]) =>
              [true, false].map((tcp) => ({
                rule: {
                  expr: [
                    { match: { op: "==", left: { meta: { key: "skuid" } }, right } },
                    {
                      match: {
                        op: "==",
                        left: { payload: { protocol, field: "daddr" } },
                        right: address,
                      },
                    },
                    ...(tcp
                      ? [
                          { match: { op: "==", left: { meta: { key: "l4proto" } }, right: "tcp" } },
                          { reject: { type: "tcp reset" } },
                        ]
                      : [{ reject: { type: "icmpx", expr: "admin-prohibited" } }]),
                  ],
                },
              })),
            ),
          ),
        ],
      });
    const problems = (specs: unknown[]) =>
      floor.liveRuleProblems(listing(specs), 1001, "nicolas", [], ["100000-165535"]);
    expect(problems(["nicolas", { range: [100000, 165535] }])).toEqual([]);
    expect(problems(["nicolas"])).toHaveLength(1);
    expect(problems(["nicolas", { range: [100000, 165534] }])).toHaveLength(1);
  });

  it("evaluates probe verdicts and requiresFloor accurately", () => {
    expect(
      floor.probeProblems({
        metadataV4: { outcome: "ECONNREFUSED", ms: 2 },
        metadataV6: { eth0: { outcome: "ENETUNREACH", ms: 1 } },
      }),
    ).toEqual([]);
    expect(
      floor.probeProblems({
        metadataV4: { outcome: "timeout", ms: 3000 },
        metadataV6: {},
      }),
    ).toHaveLength(1);
    expect(floor.requiresFloor(`Requires=${floor.UNIT}\nAfter=${floor.UNIT}\n`)).toBe(true);
    expect(floor.requiresFloor(`Requires=other.service\nAfter=${floor.UNIT}\n`)).toBe(false);
  });

  it("installs idempotently and removes cleanly in a temp root", () => {
    const root = mkdtempSync(join(tmpdir(), "egress-floor-"));
    try {
      const sys = makeFakeSystem(root);
      sys.write(floor.NFTABLES_CONF, "#!/usr/sbin/nft -f\nflush ruleset\n");
      const first = floor.install(sys, "nicolas", 1001);
      expect(first.installed).toBe(true);
      expect(first.changedFiles.length).toBeGreaterThan(0);
      expect(sys.read(floor.NFTABLES_CONF)).toContain(`include "${floor.RULES}"`);

      const second = floor.install(sys, "nicolas", 1001);
      expect(second.changedFiles).toEqual([]);

      const removed = floor.remove(sys);
      expect(removed.removed).toBe(true);
      expect(removed.tableDeleted).toBe(true);
      expect(sys.read(floor.RULES)).toBeNull();
      expect(sys.read(floor.NFTABLES_CONF)).not.toContain(`include "${floor.RULES}"`);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
