#!/usr/bin/env node
/**
 * The iOS test classes that must pass on every pull request: the server contract and web parity
 * classes, found by name so a new one joins without editing CI.
 *
 *   node ios/tools/ci-gate-tests.mjs only   -only-testing: arguments for those classes
 *   node ios/tools/ci-gate-tests.mjs skip   -skip-testing: arguments for those classes
 */

import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const TARGET = "AgentInterfaceTests";
export const TEST_DIRECTORY = fileURLToPath(new URL(`../${TARGET}`, import.meta.url));

export function gateClasses(directory = TEST_DIRECTORY) {
  const classes = readdirSync(directory)
    .filter((name) => name.endsWith(".swift"))
    .flatMap((name) => [
      ...readFileSync(join(directory, name), "utf8").matchAll(
        /^(?:@MainActor )?final class (\w*(?:Contract\w*|Parity)Tests)\b/gm,
      ),
    ])
    .map((match) => match[1])
    .sort();
  // An empty selection would make xcodebuild run nothing, or everything, and pass.
  if (!classes.length) throw new Error(`No contract or parity test class in ${directory}.`);
  return classes;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2];
  if (mode !== "only" && mode !== "skip") {
    console.error("Usage: ci-gate-tests.mjs only|skip");
    process.exit(2);
  }
  console.log(
    gateClasses()
      .map((name) => `-${mode}-testing:${TARGET}/${name}`)
      .join("\n"),
  );
}
