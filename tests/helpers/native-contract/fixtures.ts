import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { expect } from "vitest";

// The iOS app decodes these responses. Every optional field the app reads is populated, so a
// renamed or retyped field changes a committed fixture and the Swift decoding test sees it.
export const CONTRACT_DIR = fileURLToPath(
  new URL("../../../ios/AgentInterfaceTests/Contract/", import.meta.url),
);
export const UPDATE_INSTRUCTION =
  "If the API change is intended, run `UPDATE_CONTRACT=1 pnpm exec vitest run tests/native-contract.test.ts`, commit the fixtures, update the Swift types and ios/AgentInterfaceTests/ContractFixtureTests.swift, then run the iOS contract tests on the Mac mini: `bash .agents/tools/validate-ios.sh SIMULATOR_UUID test -only-testing:AgentInterfaceTests/ContractFixtureTests`.";
export const NOW = "2026-10-01T12:00:00.000Z";
export const ORIGIN = "http://127.0.0.1:3000";
export const at = (time: string) => `2026-10-01T${time}:00.000Z`;

// Request IDs this test chooses stay readable; any other UUID is server-generated and normalized.
export const IDS = {
  submission: "3f1c2a4e-8b7d-4c6e-9a5f-1d2e3c4b5a69",
  gardenSubmission: "2e0b1a3d-7a6c-4b5d-8e4f-0c1d2e3f4a58",
  steer: "6b4d2f0e-9c8a-4d7b-9e6f-1a2b3c4d5e67",
  talkAsk: "8c7d6e5f-4a3b-4c2d-8e1f-9a8b7c6d5e4f",
  run: "7d9e0f1a-2b3c-4d5e-8f60-718293a4b5c6",
  group: "c0ffee00-1234-4abc-8def-0123456789ab",
  groupUpdate: "d1e2f3a4-5678-4bcd-9efa-123456789abc",
  groupMessage: "5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9",
  groupStop: "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
  groupContext: "b2c3d4e5-f6a7-4b8c-9d0e-1f2a3b4c5d6e",
  queueItem: "4d3c2b1a-7f6e-4d5c-8b9a-0f1e2d3c4b5a",
  queueItemSecond: "5e4d3c2b-8a7f-4e6d-9c0b-1a2f3e4d5c6b",
} as const;

const ourIds = new Set<string>(Object.values(IDS));
const embeddedUuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const vaultLoginPattern = /\bvault_[0-9a-f]{12}\b/g;
const secureRequestPattern = /\bsr_[0-9a-f]{16}\b/g;
const signedFilePattern = /v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const sha256Pattern = /^[a-f0-9]{64}$/;

/** Replaces values that differ per run. The frozen clock already fixes server timestamps. */
export function normalize(
  value: unknown,
  seen = {
    uuid: new Map<string, string>(),
    vault: new Map<string, string>(),
    secure: new Map<string, string>(),
    file: new Map<string, string>(),
    hash: new Map<string, string>(),
  },
): unknown {
  if (Array.isArray(value)) return value.map((item) => normalize(item, seen));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        ["token", "csrfToken", "formKey"].includes(key) && typeof item === "string"
          ? `normalized-${key}`
          : normalize(item, seen),
      ]),
    );
  if (typeof value === "string") {
    if (sha256Pattern.test(value)) {
      if (!seen.hash.has(value)) seen.hash.set(value, String(seen.hash.size + 1).padStart(64, "0"));
      return seen.hash.get(value)!;
    }
    let text = value.replace(embeddedUuid, (match) => {
      const lower = match.toLowerCase();
      if (ourIds.has(lower)) return match;
      if (!seen.uuid.has(lower))
        seen.uuid.set(
          lower,
          `00000000-0000-4000-8000-${String(seen.uuid.size + 1).padStart(12, "0")}`,
        );
      return seen.uuid.get(lower)!;
    });
    text = text.replace(vaultLoginPattern, (match) => {
      if (!seen.vault.has(match))
        seen.vault.set(match, `vault_${String(seen.vault.size + 1).padStart(12, "0")}`);
      return seen.vault.get(match)!;
    });
    text = text.replace(secureRequestPattern, (match) => {
      if (!seen.secure.has(match))
        seen.secure.set(match, `sr_${String(seen.secure.size + 1).padStart(16, "0")}`);
      return seen.secure.get(match)!;
    });
    text = text.replace(signedFilePattern, (match) => {
      if (!seen.file.has(match)) seen.file.set(match, `v2.normalized.upload.${seen.file.size + 1}`);
      return seen.file.get(match)!;
    });
    text = text.replace(/ticket=[A-Za-z0-9_-]{20,}/g, "ticket=normalized-ticket");
    return text;
  }
  return value;
}

export function multipart(field: string, name: string, mime: string, body: string) {
  const boundary = "AgentInterfaceContract";
  return {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n${body}\r\n--${boundary}--\r\n`,
  };
}

export async function waitUntil(check: () => Promise<boolean> | boolean, message: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await check()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`Timed out waiting for: ${message}`);
}

export interface RecordedFixture {
  request: string;
  response: unknown;
}

export function listCommittedFixtureNames(directory = CONTRACT_DIR): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((file) => file.endsWith(".json"))
    .map((file) => file.slice(0, -".json".length))
    .sort();
}

export function diffDomainFixtureOwnership(
  domains: readonly { name: string; fixtures: readonly string[] }[],
  committedNames: readonly string[],
) {
  const ownerByFixture = new Map<string, string>();
  const duplicates: string[] = [];
  for (const domain of domains) {
    for (const fixture of domain.fixtures) {
      const prior = ownerByFixture.get(fixture);
      if (prior) {
        duplicates.push(`${fixture} (${prior}, ${domain.name})`);
      } else {
        ownerByFixture.set(fixture, domain.name);
      }
    }
  }
  const committed = new Set(committedNames);
  const missingCommitted = [...ownerByFixture.keys()].filter((name) => !committed.has(name)).sort();
  const orphanedCommitted = committedNames.filter((name) => !ownerByFixture.has(name)).sort();
  return { duplicates: duplicates.sort(), missingCommitted, orphanedCommitted };
}

export function prepareDomainFixtures(
  domainName: string,
  expectedFixtures: readonly string[],
  recorded: ReadonlyMap<string, RecordedFixture>,
  directory = CONTRACT_DIR,
) {
  const expectedSet = new Set(expectedFixtures);
  const missingRecorded = expectedFixtures.filter((name) => !recorded.has(name)).sort();
  const unexpectedRecorded = [...recorded.keys()].filter((name) => !expectedSet.has(name)).sort();
  expect(
    missingRecorded,
    `Domain "${domainName}" did not record declared fixtures: ${missingRecorded.join(", ")}`,
  ).toEqual([]);
  expect(
    unexpectedRecorded,
    `Domain "${domainName}" recorded undeclared fixtures: ${unexpectedRecorded.join(", ")}`,
  ).toEqual([]);

  const filesOut = new Map(
    expectedFixtures.map((name) => [
      `${name}.json`,
      JSON.stringify(normalize(recorded.get(name)!), null, 2) + "\n",
    ]),
  );

  if (process.env.UPDATE_CONTRACT === "1") return filesOut;

  const problems: string[] = [];
  for (const [file, text] of filesOut) {
    const dest = join(directory, file);
    if (!existsSync(dest)) {
      problems.push(`${file} is missing`);
      continue;
    }
    const expected = JSON.parse(readFileSync(dest, "utf8"));
    const actual = JSON.parse(text);
    if (isDeepStrictEqual(expected, actual)) continue;
    problems.push(`${file} changed`);
    expect.soft(actual, `${file} changed. ${UPDATE_INSTRUCTION}`).toEqual(expected);
  }
  expect(
    problems,
    `The iOS contract fixtures for "${domainName}" are out of date. ${UPDATE_INSTRUCTION}`,
  ).toEqual([]);
  return undefined;
}

export function writeContractFixtures(
  filesOut: ReadonlyMap<string, string>,
  directory = CONTRACT_DIR,
) {
  mkdirSync(directory, { recursive: true });
  const written: string[] = [];
  for (const [file, text] of filesOut) {
    const dest = join(directory, file);
    if (existsSync(dest)) {
      try {
        if (isDeepStrictEqual(JSON.parse(readFileSync(dest, "utf8")), JSON.parse(text))) {
          continue;
        }
      } catch {
        // Overwrite malformed existing fixture.
      }
    }
    writeFileSync(dest, text);
    written.push(dest);
  }
  if (written.length > 0) {
    const oxfmt = fileURLToPath(new URL("../../../node_modules/.bin/oxfmt", import.meta.url));
    execFileSync(oxfmt, ["--write", ...written], { stdio: "pipe" });
  }
}

export function pruneStaleContractFixtures(
  declaredFixtures: Iterable<string>,
  directory = CONTRACT_DIR,
) {
  if (!existsSync(directory)) return;
  const keep = new Set([...declaredFixtures].map((name) => `${name}.json`));
  for (const file of readdirSync(directory).filter((entry) => entry.endsWith(".json"))) {
    if (!keep.has(file)) rmSync(join(directory, file));
  }
}
