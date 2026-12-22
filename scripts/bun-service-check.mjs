#!/usr/bin/env node
/** Check the pinned Bun and its staged server bundle before systemd starts WildBots. */

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// The one Bun pin lives in .bun-version at the repository root, read by CI and deploy too.
const VERSION = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", ".bun-version"),
  "utf8",
).trim();

const SERVER_ARTIFACTS = ["index.js", "index.js.map", "terminal-host.js", "terminal-host.js.map"];
const CLIENT_ARTIFACTS = ["index.html", "sw.js"];

function isFile(target) {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function main(argv = process.argv.slice(2)) {
  let serverOnly = false;
  const positional = [];
  for (const arg of argv) {
    if (arg === "--server-only") {
      serverOnly = true;
    } else if (arg.startsWith("-")) {
      console.error("Usage: bun-service-check.mjs [--server-only] ABSOLUTE_PATH_TO_BUN");
      process.exit(2);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) {
    console.error("Usage: bun-service-check.mjs [--server-only] ABSOLUTE_PATH_TO_BUN");
    process.exit(2);
  }
  const bunPath = positional[0];
  if (!isAbsolute(bunPath)) {
    console.error("provide the absolute path to Bun");
    process.exit(2);
  }

  let version;
  try {
    version = execFileSync(bunPath, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch (error) {
    console.error(
      `Cannot run Bun at ${bunPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
  if (version !== VERSION) {
    console.error(`Expected Bun ${VERSION} at ${bunPath}, found ${version}.`);
    process.exit(1);
  }

  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const bundle = join(root, "dist", "server");
  for (const name of SERVER_ARTIFACTS) {
    const target = join(bundle, name);
    if (!isFile(target)) {
      console.error(`Missing ${target}. Run pnpm run build:server:bun.`);
      process.exit(1);
    }
  }
  if (!serverOnly) {
    const client = join(root, "dist", "client");
    for (const name of CLIENT_ARTIFACTS) {
      const target = join(client, name);
      if (!isFile(target)) {
        console.error(`Missing ${target}. Run pnpm run build:client.`);
        process.exit(1);
      }
    }
  }
  console.log(
    serverOnly
      ? `Bun ${VERSION} and the WildBots server bundle are ready.`
      : `Bun ${VERSION} and the WildBots server and client bundles are ready.`,
  );
}

main();
