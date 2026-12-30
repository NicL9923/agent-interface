import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  abilities,
  actionAbility,
  HEARTBEAT_MS,
  isNewerVersion,
  LINK_CLOSE_CODES,
  MAX_FRAME,
  MAX_IN_FLIGHT,
  PROTOCOL,
  STALE_MS,
  STATE_LIMITS,
  stateSchema,
} from "../../src/server/mac-link.js";
import { ACTION_LIMITS } from "../../src/server/mcp/mac-tools.js";

const fixturePath = fileURLToPath(
  new URL("../../mac/Tests/WildBotsMacCoreTests/Fixtures/link-contract.json", import.meta.url),
);

const versionCases: [latest: string, installed: string][] = [
  ["1.1", "1.0"],
  ["1.10", "1.2"],
  ["2.0", "1.9.9"],
  ["1.0.1", "1.0"],
  ["1.0", "1.0.0"],
  ["1.0", "1.1"],
  ["1.2", "1.10"],
  ["1.0.0.1", "1.0.0.0"],
  ["1.0.0.0.1", "1.0"],
  ["next", "1.0"],
  ["1.1", "dev"],
];

function buildContract() {
  return {
    protocol: PROTOCOL,
    maxFrameBytes: MAX_FRAME,
    maxInFlight: MAX_IN_FLIGHT,
    heartbeatMs: HEARTBEAT_MS,
    staleMs: STALE_MS,
    closeCodes: LINK_CLOSE_CODES,
    abilities: [...abilities],
    actionAbility,
    stateLimits: STATE_LIMITS,
    actionLimits: ACTION_LIMITS,
    serverFrames: {
      welcome: {
        type: "welcome",
        protocol: PROTOCOL,
        latestVersion: "1.2",
        assistants: [{ id: "patch", name: "Patch" }],
      },
      assistants: {
        type: "assistants",
        assistants: [
          { id: "patch", name: "Patch" },
          { id: "kit", name: "Kit" },
        ],
      },
      access_requested: {
        type: "access_requested",
        assistantId: "patch",
        assistantName: "Patch",
        action: "run",
        scheduled: false,
      },
      invoke: {
        type: "invoke",
        id: "inv-contract-1",
        assistantId: "patch",
        assistantName: "Patch",
        scheduled: false,
        action: "run",
        args: { command: "pwd", timeoutSeconds: 30 },
        timeoutMs: 30_000,
      },
      cancel: {
        type: "cancel",
        id: "inv-contract-1",
      },
      ack: {
        type: "ack",
        id: "inv-contract-1",
      },
      revoked: {
        type: "revoked",
      },
    },
    versionComparisons: versionCases.map(([latest, installed]) => ({
      latest,
      installed,
      newer: isNewerVersion(latest, installed),
    })),
  };
}

describe("Mac link protocol contract", () => {
  it("matches the shared Mac Swift fixture", () => {
    const expected = buildContract();
    if (process.env.UPDATE_MAC_CONTRACT === "1") {
      mkdirSync(dirname(fixturePath), { recursive: true });
      writeFileSync(fixturePath, JSON.stringify(expected, null, 2) + "\n", "utf8");
    }
    const committed = JSON.parse(readFileSync(fixturePath, "utf8")) as unknown;
    expect(
      committed,
      "If the Mac link contract change is intended, run `UPDATE_MAC_CONTRACT=1 pnpm exec vitest run tests/computer/mac-contract.test.ts` and update mac/.",
    ).toEqual(expected);
  });

  it("accepts a Swift-shaped state at every wire limit and rejects one past any limit", () => {
    const maxName = "f".repeat(STATE_LIMITS.maxFolderNameLength);
    const maxPath = "/" + "p".repeat(STATE_LIMITS.maxFolderPathLength - 1);
    const maxAssistantId = "a".repeat(STATE_LIMITS.maxAssistantIdLength);
    const atLimits = {
      paused: false,
      screenLocked: true,
      screenPermission: "granted" as const,
      folders: Array.from({ length: STATE_LIMITS.maxFolders }, (_, index) => ({
        name: index === 0 ? maxName : `f-${index}`,
        path: index === 0 ? maxPath : `/tmp/f-${index}`,
      })),
      grants: Array.from({ length: STATE_LIMITS.maxGrants }, (_, index) => ({
        assistantId: index === 0 ? maxAssistantId : `bot-${index}`,
        abilities: [...abilities],
        unattended: index % 2 === 0,
      })),
    };
    expect(stateSchema.safeParse(atLimits).success).toBe(true);
    expect(
      stateSchema.safeParse({
        ...atLimits,
        folders: [...atLimits.folders, { name: "extra", path: "/tmp/extra" }],
      }).success,
    ).toBe(false);
    expect(
      stateSchema.safeParse({
        ...atLimits,
        grants: [...atLimits.grants, { assistantId: "extra", abilities: [], unattended: false }],
      }).success,
    ).toBe(false);
    expect(
      stateSchema.safeParse({
        ...atLimits,
        folders: [{ name: maxName + "x", path: "/tmp/x" }],
      }).success,
    ).toBe(false);
    expect(
      stateSchema.safeParse({
        ...atLimits,
        folders: [{ name: "x", path: maxPath + "x" }],
      }).success,
    ).toBe(false);
    expect(
      stateSchema.safeParse({
        ...atLimits,
        grants: [{ assistantId: maxAssistantId + "x", abilities: [], unattended: false }],
      }).success,
    ).toBe(false);
  });
});
