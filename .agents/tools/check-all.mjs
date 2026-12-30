#!/usr/bin/env node
/**
 * Run this repository's full check battery the same way in every worktree.
 *
 * The command is `.agents/tools/check-all`. It runs fast checks (typecheck, lint, format, docs, build)
 * in parallel, then bun, test and e2e sequentially, stops at the first failure unless told to keep
 * going, and prints one summary table (plus a versioned machine summary JSON file).
 *
 * Around the checks it handles:
 * - Heavy suites timing out under each other: at most `--heavy-slots` of test and e2e share the machine.
 *   Playwright workers bind ephemeral loopback ports, so parallel e2e runs do not need a port lock.
 * - A node_modules that is missing, or older than pnpm-lock.yaml: refuses to run and prints the fix.
 * - WebKit on Linux hosts without WebKit system libraries (e.g. Fedora): runs Chromium on the host and
 *   WebKit in Playwright's digest-pinned noble container under podman, refusing if podman is absent.
 *
 * Logic lives in typed modules under `.agents/tools/check-all-lib/`. This file preserves the public
 * CLI entry point and module exports.
 */

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { runBattery } from "./check-all-lib/execution.ts";
import { renderSummary } from "./check-all-lib/reporting.ts";
import {
  EXIT_LOCK_TIMEOUT,
  EXIT_USAGE,
  LockTimeout,
  ROOT,
  Refusal,
  cacheDir,
} from "./check-all-lib/types.ts";

/** @public */
export {
  CHECK_REPORT_SCHEMA_VERSION,
  CHECKS,
  COUNTED,
  EXIT_LOCK_TIMEOUT,
  EXIT_USAGE,
  FAST_CHECK_NAMES,
  FAST_PARALLEL,
  HEAVY,
  LockTimeout,
  NEEDS,
  ROOT,
  Refusal,
  WEBKIT_LAUNCH_TIMEOUT,
  WEBKIT_PROBE,
  CONTAINER_NODE_CHECK,
  CONTAINER_PIDS_LIMIT,
  cacheDir,
  formatSeconds,
  stripAnsi,
} from "./check-all-lib/types.ts";
/** @public */
export {
  acquireFlockSlot,
  acquireMachineLock,
  machineHeavyLockPath,
  resolveHeavyLock,
} from "./check-all-lib/locks.ts";
/** @public */
export { containerCommand, planE2e, selectChecks } from "./check-all-lib/planning.ts";
/** @public */
export {
  checkInstall,
  checkNode,
  findOnPath,
  findPodman,
  lockDrift,
  parsePnpmLock,
  playwrightImage,
  resolveBun,
  webkitFailure,
} from "./check-all-lib/prerequisites.ts";
/** @public */
export { formatCounts, renderSummary } from "./check-all-lib/reporting.ts";
/** @public */
export { parseBuildModules } from "./check-all-lib/results.ts";
/** @public */
export { removeContainer, runBattery, runProcess } from "./check-all-lib/execution.ts";

export async function main(argv = process.argv.slice(2), { root = ROOT, cache = cacheDir() } = {}) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      options: {
        only: { type: "string" },
        skip: { type: "string" },
        "keep-going": { type: "boolean", default: false },
        verbose: { type: "boolean", default: false },
        "heavy-slots": { type: "string" },
        "lock-timeout": { type: "string", default: "1800" },
        "check-timeout": { type: "string", default: "1800" },
        json: { type: "boolean", default: false },
        "summary-json": { type: "string" },
        baseline: { type: "string" },
      },
    }));
  } catch (error) {
    console.error(`check-all: ${error instanceof Error ? error.message : String(error)}`);
    return EXIT_USAGE;
  }

  try {
    const { results, warnings, interrupted, wallSeconds, summary } = await runBattery(
      root,
      {
        only: values.only,
        skip: values.skip,
        keepGoing: Boolean(values["keep-going"]),
        verbose: Boolean(values.verbose),
        heavySlots: values["heavy-slots"],
        lockTimeout: Number(values["lock-timeout"]),
        checkTimeout: Number(values["check-timeout"]),
        summaryJsonPath: values["summary-json"] || process.env.CHECK_ALL_SUMMARY_FILE || undefined,
        baselinePath: values.baseline || undefined,
      },
      cache,
    );
    const rendered = renderSummary(results, warnings, {
      wallSeconds,
      comparison: summary.performance.comparison,
    });
    if (values.json) {
      console.error("\n" + rendered);
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log("\n" + rendered);
    }
    if (interrupted) return 130;
    return results.every((r) => r.status === "pass" || r.status === "skipped") ? 0 : 1;
  } catch (error) {
    if (error instanceof LockTimeout) {
      console.error(`check-all: ${error.message}`);
      return EXIT_LOCK_TIMEOUT;
    }
    if (error instanceof Refusal) {
      console.error(`check-all: ${error.message}`);
      return EXIT_USAGE;
    }
    console.error(`check-all: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().then((code) => process.exit(code));
}
