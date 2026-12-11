// Keeps the retired Hermes runtime's names from growing back. Comments and test names that name a
// system that is gone read as truth to the next person or agent. Legacy data handling remains, each
// for a reason. Remove an entry when its file stops needing it, and lower its count when it needs less.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// What git grep looks for in every tracked text file: the runtime, its add-on, and files that left
// with it. `retired` then decides each line; xterm's `addon-fit` has no hyphen, so it never matches.
const needles = [
  "hermes",
  "add-on",
  "hosted_room_context",
  "account_usage.py",
  "extension.py",
  "deploy_common",
  "release-app.py",
  "scheduler_delivery",
  "_job_owner_profile",
];
const retired =
  /hermes|\badd-ons?\b|hosted_room_context|account_usage\.py|extension\.py|deploy_common|release-app\.py|scheduler_delivery|_job_owner_profile/i;

const allowed: Record<string, { count: number; reason: string }> = {
  "README.md": { count: 1, reason: "`hermes-prod` is the production SSH host's real name." },
  "scripts/deploy.ts": {
    count: 1,
    reason: "`hermes-prod` is the production SSH host's real name.",
  },
  "src/server/harness/process-spawn.ts": {
    count: 1,
    reason: "Strips `HERMES_` variables a host may still set from harness processes.",
  },
  "src/server/store-database.ts": {
    count: 6,
    reason: "Migrates databases from before the runtime was native, including `'hermes'` rows.",
  },
  "src/shared/memory.ts": {
    count: 1,
    reason: "`hermes-import` is an actor value stored on imported memory entries.",
  },
  "src/shared/event-copy.ts": {
    count: 1,
    reason:
      "Recognizes event titles stored before the native runtime; rows expire after 2026-12-26.",
  },
  "ios/AgentInterface/ExperienceViews.swift": {
    count: 1,
    reason: "Mirrors event-copy.ts's stored legacy event titles; remove with it after 2026-12-26.",
  },
  "ios/AgentInterfaceTests/Vectors/event-copy.json": {
    count: 6,
    reason: "Vectors proving both platforms still read the stored legacy event titles.",
  },
  "tests/store-migrations.test.ts": {
    count: 26,
    reason: "Builds pre-native databases to prove store-database.ts migrates them.",
  },
  "tests/system-terminal.test.ts": {
    count: 2,
    reason: "Proves process-spawn.ts strips `HERMES_` variables.",
  },
};

// Historical records, which describe the system as it was. scripts/doc-budget.json lists them, so the
// two guards always agree on what is history.
const history = new Set<string>([
  ...(JSON.parse(readFileSync("scripts/doc-budget.json", "utf8")) as { excluded: string[] })
    .excluded,
  "tests/retired-names.test.ts",
]);

const rule = [
  "Name the current layer instead of the retired Hermes runtime: in server and harness code",
  '"the runtime", "the harness" for a provider driver, or "the turn engine"; in src/shared and',
  'client code "the server"; "the harness\'s tool name" for tools; "WildBots" in user-facing words.',
  "Code that still handles legacy data needs an entry in tests/retired-names.test.ts with a reason.",
].join("\n");

/** Lines naming the retired runtime, per tracked text file. */
function scan() {
  let output = "";
  try {
    output = execFileSync(
      "git",
      ["grep", "-z", "-n", "-I", "-i", "-F", ...needles.flatMap((needle) => ["-e", needle])],
      { encoding: "utf8", maxBuffer: 1 << 26 },
    );
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error; // 1 means nothing matched.
  }
  const found = new Map<string, string[]>();
  for (const row of output.split("\n")) {
    const [path, line, text] = row.split("\0");
    if (!path || history.has(path) || !retired.test(text)) continue;
    found.set(path, [...(found.get(path) ?? []), `${path}:${line}: ${text.trim()}`]);
  }
  return found;
}

/** Every way the scan and the allowlist disagree, each as a line to act on. */
function problems(found: Map<string, string[]>) {
  const out: string[] = [];
  for (const [path, lines] of found) {
    const entry = allowed[path];
    if (!entry) out.push(...lines);
    else if (lines.length > entry.count)
      out.push(`${path}: ${lines.length} lines, allowed ${entry.count}:`, ...lines);
  }
  for (const [path, { count }] of Object.entries(allowed)) {
    const seen = found.get(path)?.length ?? 0;
    if (seen < count)
      out.push(
        seen
          ? `${path}: allowed ${count} but only ${seen} remain; lower the entry.`
          : `${path}: no longer names it; remove the entry.`,
      );
  }
  return out;
}

describe("retired runtime names", () => {
  it("appear only where legacy data still needs them", () => {
    const found = problems(scan());
    expect(found, `${found.join("\n")}\n\n${rule}`).toEqual([]);
  });

  it("report a new line, a file over its count and a stale entry", () => {
    const found = new Map([
      ["src/app/new.ts", ["src/app/new.ts:3: // Hermes answers."]],
      ["README.md", ["README.md:84: hermes-prod", "README.md:90: Hermes again"]],
      ["src/server/store-database.ts", ["src/server/store-database.ts:661: 'hermes'"]],
    ]);
    expect(problems(found)).toEqual([
      "src/app/new.ts:3: // Hermes answers.",
      "README.md: 2 lines, allowed 1:",
      "README.md:84: hermes-prod",
      "README.md:90: Hermes again",
      "scripts/deploy.ts: no longer names it; remove the entry.",
      "src/server/harness/process-spawn.ts: no longer names it; remove the entry.",
      "src/server/store-database.ts: allowed 6 but only 1 remain; lower the entry.",
      "src/shared/memory.ts: no longer names it; remove the entry.",
      "src/shared/event-copy.ts: no longer names it; remove the entry.",
      "ios/AgentInterface/ExperienceViews.swift: no longer names it; remove the entry.",
      "ios/AgentInterfaceTests/Vectors/event-copy.json: no longer names it; remove the entry.",
      "tests/store-migrations.test.ts: no longer names it; remove the entry.",
      "tests/system-terminal.test.ts: no longer names it; remove the entry.",
    ]);
  });

  it("match every needle git grep looks for, the retired add-on, but not xterm's addon", () => {
    expect(needles.filter((needle) => !retired.test(needle))).toEqual([]);
    expect(
      ["the add-on saved it", "older add-ons", "src/hermes/extension.py"].map((line) =>
        retired.test(line),
      ),
    ).toEqual([true, true, true]);
    expect(
      ['import("@xterm/addon-fit")', "emulator.loadAddon(addon)"].map((line) => retired.test(line)),
    ).toEqual([false, false]);
  });
});
