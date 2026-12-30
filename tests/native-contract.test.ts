import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { ApiRoute } from "../src/shared/api.js";
import {
  authAndSessionsDomain,
  preferencesAndProvidersDomain,
} from "./helpers/native-contract/domains/auth-and-preferences.js";
import {
  bootstrapAndLiveActivityDomain,
  botsAndUploadsDomain,
} from "./helpers/native-contract/domains/bots-and-bootstrap.js";
import {
  devicesAndComputerDomain,
  listsAndRemindersDomain,
  tasksAndConfirmationsDomain,
} from "./helpers/native-contract/domains/devices-and-household.js";
import {
  groupsDomain,
  routinesDomain,
} from "./helpers/native-contract/domains/groups-and-routines.js";
import {
  conversationAndVoiceDomain,
  messagingAndQueueDomain,
} from "./helpers/native-contract/domains/messaging-and-conversations.js";
import {
  historyAndDeliverablesDomain,
  memoryAndLearningDomain,
  todayAndSearchDomain,
} from "./helpers/native-contract/domains/overview-and-memory.js";
import {
  googleAndIntegrationsDomain,
  vaultDomain,
} from "./helpers/native-contract/domains/vault-and-integrations.js";
import {
  CONTRACT_DIR,
  diffDomainFixtureOwnership,
  listCommittedFixtureNames,
  pruneStaleContractFixtures,
  prepareDomainFixtures,
  writeContractFixtures,
} from "./helpers/native-contract/fixtures.js";
import { withContractHarness, type ContractDomain } from "./helpers/native-contract/harness.js";
import {
  apiRouteManifest,
  diffSwiftContractCoverage,
  matchesApiRoute,
  type ApiRouteContractEntry,
} from "./helpers/native-contract/manifest.js";

const contractDomains: readonly ContractDomain[] = [
  authAndSessionsDomain,
  preferencesAndProvidersDomain,
  botsAndUploadsDomain,
  bootstrapAndLiveActivityDomain,
  messagingAndQueueDomain,
  conversationAndVoiceDomain,
  groupsDomain,
  routinesDomain,
  todayAndSearchDomain,
  historyAndDeliverablesDomain,
  memoryAndLearningDomain,
  vaultDomain,
  googleAndIntegrationsDomain,
  devicesAndComputerDomain,
  tasksAndConfirmationsDomain,
  listsAndRemindersDomain,
];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("native contract domains", () => {
  const attempted = new Set<string>();
  const prepared = new Map<string, Map<string, string>>();

  async function runDomainContract(domain: ContractDomain) {
    attempted.add(domain.name);
    const recorded = await withContractHarness(domain.options, domain.run);
    const files = prepareDomainFixtures(domain.name, domain.fixtures, recorded);
    if (files) prepared.set(domain.name, files);
  }

  afterAll(() => {
    // Don't write any domain when another selected domain failed.
    if (!prepared.size || prepared.size !== attempted.size) return;
    const files = new Map([...prepared.values()].flatMap((domain) => [...domain]));
    writeContractFixtures(files);
    // A focused run knows nothing about fixtures owned by unselected domains.
    if (prepared.size === contractDomains.length)
      pruneStaleContractFixtures(contractDomains.flatMap((domain) => domain.fixtures));
  });

  it("auth and sessions", () => runDomainContract(authAndSessionsDomain));
  it("preferences, models, and provider accounts", () =>
    runDomainContract(preferencesAndProvidersDomain));
  it("bots, profiles, and uploads", () => runDomainContract(botsAndUploadsDomain));
  it("bootstrap and live activity", () => runDomainContract(bootstrapAndLiveActivityDomain));
  it("messaging, drafts, presence, and queue", () => runDomainContract(messagingAndQueueDomain));
  it("conversation, files, cards, and voice", () => runDomainContract(conversationAndVoiceDomain));
  it("groups", () => runDomainContract(groupsDomain));
  it("routines", () => runDomainContract(routinesDomain));
  it("today, automations, and search", () => runDomainContract(todayAndSearchDomain));
  it("history, saved, channels, and deliverables", () =>
    runDomainContract(historyAndDeliverablesDomain));
  it("memory and learning", () => runDomainContract(memoryAndLearningDomain));
  it("vault", () => runDomainContract(vaultDomain));
  it("google and integrations", () => runDomainContract(googleAndIntegrationsDomain));
  it("push, direct routes, computer, and mac devices", () =>
    runDomainContract(devicesAndComputerDomain));
  it("tasks and confirmations", () => runDomainContract(tasksAndConfirmationsDomain));
  it("lists and reminders", () => runDomainContract(listsAndRemindersDomain));
});

describe("native contract coverage guards", () => {
  it("assigns every committed iOS contract fixture to exactly one domain", () => {
    const committed = listCommittedFixtureNames();
    expect(committed.length).toBeGreaterThan(0);
    expect(diffDomainFixtureOwnership(contractDomains, committed)).toEqual({
      duplicates: [],
      missingCommitted: [],
      orphanedCommitted: [],
    });
  });

  it("maps every ApiRoute in the coverage manifest to a matching committed fixture or explicit exemption", () => {
    const committed = new Set(listCommittedFixtureNames());
    for (const [route, entry] of Object.entries(apiRouteManifest) as [
      ApiRoute,
      ApiRouteContractEntry,
    ][]) {
      if (!("fixture" in entry)) continue;
      expect(
        committed.has(entry.fixture),
        `Manifest route "${route}" references missing fixture "${entry.fixture}.json"`,
      ).toBe(true);
      const fixtureData = JSON.parse(
        readFileSync(join(CONTRACT_DIR, `${entry.fixture}.json`), "utf8"),
      ) as { request: string };
      expect(
        matchesApiRoute(fixtureData.request, route),
        `Manifest route "${route}" mapped to "${entry.fixture}.json", whose request is "${fixtureData.request}"`,
      ).toBe(true);
    }
  });

  it("covers every committed iOS contract fixture in ContractFixtureTests.swift", () => {
    const swiftPath = fileURLToPath(
      new URL("../ios/AgentInterfaceTests/ContractFixtureTests.swift", import.meta.url),
    );
    const swiftSource = readFileSync(swiftPath, "utf8");
    const fixtureNames = listCommittedFixtureNames();
    expect(fixtureNames.length).toBeGreaterThan(0);
    const { missing, stale } = diffSwiftContractCoverage(fixtureNames, swiftSource);
    expect(
      missing,
      "Add decoding checks to ios/AgentInterfaceTests/ContractFixtureTests.swift",
    ).toEqual([]);
    expect(
      stale,
      "Remove stale checks from ios/AgentInterfaceTests/ContractFixtureTests.swift",
    ).toEqual([]);
  });

  it("detects missing and stale Swift contract fixture checks", () => {
    const sample = `
      "bootstrap": check(Bootstrap.self) { _ in },
      "removed-fixture": check(Ok.self) { _ in },
    `;
    expect(diffSwiftContractCoverage(["bootstrap", "vault"], sample)).toEqual({
      missing: ["vault"],
      stale: ["removed-fixture"],
    });
  });

  it("detects duplicate, missing, and orphaned domain fixture ownership", () => {
    expect(
      diffDomainFixtureOwnership(
        [
          { name: "alpha", fixtures: ["shared", "missing-json"] },
          { name: "beta", fixtures: ["shared"] },
        ],
        ["shared", "orphan"],
      ),
    ).toEqual({
      duplicates: ["shared (alpha, beta)"],
      missingCommitted: ["missing-json"],
      orphanedCommitted: ["orphan"],
    });
  });
});
