/**
 * Process execution (with optional peak RSS measurement), podman cleanup, and battery orchestration.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { acquireFlockSlot, acquireMachineLock, resolveHeavyLock } from "./locks.ts";
import {
  buildEnvironmentInfo,
  buildMachineSummary,
  compareRunWithBaseline,
  findLatestComparableBaseline,
  loadMachineSummary,
  persistRunHistory,
} from "./performance.ts";
import { buildCheckPlan, buildSelectionBreadth, planE2e, selectChecks } from "./planning.ts";
import { checkInstall, checkNode, resolveBun } from "./prerequisites.ts";
import { parseBuildModules, parseSuiteReportFile } from "./results.ts";
import {
  CHECKS,
  HEAVY,
  NEEDS,
  Refusal,
  formatSeconds,
  stripAnsi,
  type BatteryOptions,
  type BatteryResult,
  type CheckName,
  type CheckResultRecord,
  type CheckStep,
  type ProcessOutcome,
} from "./types.ts";

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException | null)?.code === "EPERM";
  }
}

function stopGroup(pid: number, graceMs = 10_000): Promise<void> {
  return new Promise((resolveStop) => {
    try {
      process.kill(-pid, "SIGINT");
    } catch {
      resolveStop();
      return;
    }
    const deadline = Date.now() + graceMs;
    const poll = setInterval(() => {
      if (!pidAlive(pid)) {
        clearInterval(poll);
        resolveStop();
      } else if (Date.now() >= deadline) {
        clearInterval(poll);
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          /* Already gone. */
        }
        resolveStop();
      }
    }, 100);
  });
}

export function parsePeakRssKb(text: string): number | null {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line !== undefined && /^\d+$/.test(line)) {
      const value = Number(line);
      if (Number.isFinite(value) && value >= 0) return value;
    }
  }
  return null;
}

function linuxTimeWrapper(): string | null {
  if (process.platform !== "linux") return null;
  const candidate = "/usr/bin/time";
  try {
    accessSync(candidate, constants.X_OK);
    return candidate;
  } catch {
    return null;
  }
}

export interface RunProcessOptions {
  measureMemory?: boolean | undefined;
}

export function runProcess(
  argv: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  logFile: string,
  timeoutSeconds: number,
  verbose: boolean,
  options: RunProcessOptions = {},
): Promise<ProcessOutcome> {
  mkdirSync(dirname(logFile), { recursive: true });
  const timeBin = options.measureMemory !== false ? linuxTimeWrapper() : null;
  const rssFile = timeBin ? `${logFile}.rss` : null;
  if (rssFile) rmSync(rssFile, { force: true });

  const command = timeBin ?? argv[0];
  const args = timeBin ? ["-o", rssFile!, "-f", "%M", ...argv] : argv.slice(1);
  if (!command) {
    return Promise.resolve({
      code: 1,
      output: "Empty command.\n",
      timedOut: false,
      interrupted: false,
      peakRssBytes: null,
      memorySource: null,
    });
  }

  return new Promise((resolveRun) => {
    const chunks: Buffer[] = [];
    let timedOut = false;
    let interrupted = false;
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    const onData = (buf: Buffer): void => {
      chunks.push(buf);
      if (verbose) process.stderr.write(buf);
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);

    const timer = setTimeout(() => {
      timedOut = true;
      if (child.pid) void stopGroup(child.pid);
    }, timeoutSeconds * 1000);

    const onSignal = (): void => {
      interrupted = true;
      if (child.pid) void stopGroup(child.pid);
    };
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);

    const finish = (code: number | null): void => {
      clearTimeout(timer);
      process.removeListener("SIGINT", onSignal);
      process.removeListener("SIGTERM", onSignal);
      const output = Buffer.concat(chunks).toString("utf8");
      writeFileSync(logFile, output, "utf8");

      let peakRssBytes: number | null = null;
      let memorySource: string | null = null;
      if (rssFile && existsSync(rssFile)) {
        try {
          const kb = parsePeakRssKb(readFileSync(rssFile, "utf8"));
          if (kb !== null) {
            peakRssBytes = kb * 1024;
            memorySource = "usr-bin-time-max-rss";
          }
        } catch {
          /* Leave memory metrics null when the sidecar file cannot be read. */
        } finally {
          rmSync(rssFile, { force: true });
        }
      }

      resolveRun({
        code: code ?? 1,
        output,
        timedOut,
        interrupted,
        peakRssBytes,
        memorySource,
      });
    };

    child.once("error", (error: Error) => {
      chunks.push(Buffer.from(`${error.message}\n`));
      finish(1);
    });
    child.once("close", (code: number | null) => finish(code));
  });
}

export function removeContainer(podman: string, name: string): string | null {
  const res = spawnSync(podman, ["rm", "--force", "--ignore", "--time", "5", name], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (res.error) return `podman rm could not run: ${res.error.message}`;
  if (res.status !== 0) {
    return `podman rm exited ${res.status}: ${(res.stderr || res.stdout || "").trim().slice(-300)}`;
  }
  return null;
}

function pruneLogs(directory: string, keep: number, current: string): void {
  if (!existsSync(directory)) return;
  const dirs = readdirSync(directory)
    .map((name) => join(directory, name))
    .filter((p) => p !== current && statSync(p).isDirectory())
    .sort();
  for (const old of dirs.slice(0, Math.max(0, dirs.length - keep))) {
    rmSync(old, { recursive: true, force: true });
  }
}

export async function runBattery(
  root: string,
  options: BatteryOptions,
  cache: string,
  log: (msg: string) => void = (msg) => console.error(`check-all: ${msg}`),
  env: NodeJS.ProcessEnv = process.env,
): Promise<BatteryResult> {
  const now = options.now ?? (() => Date.now());
  const batteryStarted = now();
  const names = selectChecks(options);
  if (!names.length) throw new Refusal("Nothing to run after --only and --skip.");

  const rawSlots = options.heavySlots ?? env.CHECK_ALL_HEAVY_SLOTS ?? "1";
  const slots = Number(rawSlots);
  if (!Number.isInteger(slots) || slots < 1) {
    throw new Refusal(
      `Heavy slot count must be a whole number >= 1, got ${JSON.stringify(rawSlots)}.`,
    );
  }

  checkNode(root, env);
  const warnings = checkInstall(root);
  for (const warning of warnings) log(`warning: ${warning}`);

  if (
    names.includes("e2e") &&
    !names.includes("build") &&
    !existsSync(join(root, "dist/client/index.html"))
  ) {
    throw new Refusal(
      "e2e serves dist/client, which is not built. Fix: pnpm run build, or do not --skip build.",
    );
  }

  const bun = names.includes("bun") ? await resolveBun(root, env) : null;
  const explicitOnly = (options.only ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (bun?.error && explicitOnly.includes("bun")) {
    throw new Refusal(`--only requested bun, but ${bun.error}`);
  }

  const stamp = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "");
  const logsDir = join(cache, "logs", `${stamp}-${process.pid}-${root.split("/").pop() ?? "repo"}`);
  const reportsDir = join(logsDir, "reports");
  pruneLogs(join(cache, "logs"), 30, logsDir);
  mkdirSync(reportsDir, { recursive: true });

  const plan = buildCheckPlan(names, { bun, reportsDir });
  const locksDir = join(cache, "locks");
  const childEnv: NodeJS.ProcessEnv = { ...env, NO_COLOR: "1" };
  const results: CheckResultRecord[] = [];
  const failed = new Set<string>();
  const heavyLock = names.some((check) => HEAVY.has(check))
    ? resolveHeavyLock(env, options.platform)
    : null;
  if (heavyLock?.mode === "unlocked") {
    log("no heavy lock available on this host; running heavy checks without a lock");
  }

  let webkitContainerUsed = false;

  const executeStep = async (
    check: CheckName,
    step: CheckStep,
    stepEnv: NodeJS.ProcessEnv,
    queuedSec: number,
  ): Promise<{ result: CheckResultRecord; tailLines: string; logFile: string }> => {
    const safeName = step.name.replace(/[^a-z0-9-]+/gi, "-").replace(/-+$/, "");
    const logFile = join(logsDir, `${safeName}.log`);
    if (step.reportPath) {
      mkdirSync(dirname(step.reportPath), { recursive: true });
      rmSync(step.reportPath, { force: true });
    }
    const mergedEnv: NodeJS.ProcessEnv = step.env ? { ...stepEnv, ...step.env } : stepEnv;
    const started = now();
    let outcome: ProcessOutcome;
    try {
      outcome = await runProcess(
        step.argv,
        root,
        mergedEnv,
        logFile,
        options.checkTimeout,
        Boolean(options.verbose),
        // Avoid recording the host podman client's RSS as WebKit's memory.
        { measureMemory: step.container === null },
      );
    } finally {
      if (step.container) {
        const [podmanBin, containerName] = step.container;
        const rmErr = removeContainer(podmanBin, containerName);
        if (rmErr) {
          warnings.push(
            `could not remove the container ${containerName} (${rmErr}). Remove it with: ${podmanBin} rm --force ${containerName}`,
          );
        }
      }
    }
    const seconds = Math.max(0, (now() - started) / 1000);
    const status = outcome.interrupted
      ? "interrupted"
      : outcome.timedOut
        ? "timeout"
        : outcome.code === 0
          ? "pass"
          : "fail";

    let counts = step.check === "build" ? parseBuildModules(outcome.output) : {};
    let reportMeta: CheckResultRecord["report"] = {
      kind: null,
      completeness: "not_applicable",
      reportPath: null,
      diagnostic: null,
      webkitContainer: Boolean(step.webkitContainer),
      projects: step.projects ? [...step.projects] : [],
      shard: null,
    };
    let suiteDurationMs: number | null = null;
    let fixtureStartupMs: number | null = null;
    let beforeHooksMs: number | null = null;
    let retries: NonNullable<CheckResultRecord["metrics"]>["retries"] = {
      retries: null,
      retriedTests: null,
      flakyTests: null,
      source: "unavailable",
    };
    let selectedFiles: number | null = null;
    let selectedTests: number | null = null;
    let selectedProjects: string[] = step.projects ? [...step.projects] : [];
    let shard: string | null = null;

    if (step.reportKind && step.reportPath) {
      const parsed = parseSuiteReportFile(step.reportKind, step.reportPath, { cwd: root });
      counts = parsed.counts;
      suiteDurationMs = parsed.suiteDurationMs;
      fixtureStartupMs = parsed.fixtureStartupMs;
      beforeHooksMs = parsed.beforeHooksMs;
      retries = parsed.retries;
      selectedFiles = parsed.selectedFiles;
      selectedTests = parsed.selectedTests;
      if (parsed.selectedProjects.length > 0) selectedProjects = parsed.selectedProjects;
      shard = parsed.shard;
      reportMeta = {
        kind: step.reportKind,
        completeness: parsed.completeness,
        reportPath: step.reportPath,
        diagnostic: parsed.diagnostic,
        webkitContainer: Boolean(step.webkitContainer),
        projects: selectedProjects,
        shard,
      };
      if (status === "pass" && parsed.completeness !== "complete") {
        warnings.push(
          `${step.name}: structured ${step.reportKind} report is ${parsed.completeness} (${parsed.diagnostic ?? "no diagnostic"}).`,
        );
      }
    }

    const tailLines = stripAnsi(outcome.output).trim().split(/\r?\n/).slice(-25).join("\n");
    log(`${step.name}: ${status} in ${formatSeconds(seconds)}`);
    const result: CheckResultRecord = {
      name: step.name,
      check,
      status,
      queued: queuedSec,
      seconds,
      counts,
      log: logFile,
      detail: status === "pass" ? "" : tailLines,
      report: reportMeta,
      metrics: {
        timing: {
          durationMs: Math.round(seconds * 1000),
          queuedMs: Math.round(queuedSec * 1000),
          suiteDurationMs,
          fixtureStartupMs,
          beforeHooksMs,
        },
        retries,
        memory: {
          peakRssBytes: outcome.peakRssBytes,
          source: outcome.memorySource,
        },
        selection: {
          scope: shard ? "sharded" : plan.names.length === CHECKS.length ? "full" : "filtered",
          selectedFiles,
          selectedTests,
          selectedProjects,
          shard,
        },
      },
    };
    return { result, tailLines, logFile };
  };

  let interrupted = false;
  let completedCount = 0;

  if (plan.fastNames.length > 0) {
    const rangeLabel =
      plan.fastNames.length === 1
        ? `[1/${plan.names.length}] ${plan.fastNames[0]}`
        : `[1-${plan.fastNames.length}/${plan.names.length}] parallel: ${plan.fastNames.join(", ")}`;
    log(rangeLabel);
    const fastOutcomes = await Promise.all(
      plan.fastNames.map((check) => {
        const step = plan.stepMap[check][0];
        if (!step) throw new Error(`Missing planned step for ${check}`);
        return executeStep(check, step, { ...childEnv }, 0);
      }),
    );
    completedCount = plan.fastNames.length;
    for (const { result, tailLines, logFile } of fastOutcomes) {
      results.push(result);
      if (result.status !== "pass") {
        failed.add(result.check);
        if (tailLines) {
          console.error(
            `\n--- ${result.name}: last lines (full output: ${logFile}) ---\n${tailLines}\n`,
          );
        }
        if (result.status === "interrupted") interrupted = true;
      }
    }
  }

  if (!interrupted && (failed.size === 0 || options.keepGoing)) {
    for (let idx = 0; idx < plan.sequentialNames.length; idx += 1) {
      const check = plan.sequentialNames[idx];
      if (!check) continue;
      const dep = NEEDS[check];
      if (dep && failed.has(dep)) {
        results.push({
          name: check,
          check,
          status: "skipped",
          queued: 0,
          seconds: 0,
          counts: {},
          detail: `skipped because ${dep} failed`,
        });
        continue;
      }

      log(`[${completedCount + idx + 1}/${plan.names.length}] ${check}`);

      if (check === "bun") {
        if (!bun?.bin) {
          const reason = bun?.error ?? "pinned Bun unavailable";
          warnings.push(
            `skipped bun validation (build:server:bun, bun-service-check.mjs, smoke:bun): ${reason}`,
          );
          results.push({
            name: "bun",
            check: "bun",
            status: "skipped",
            queued: 0,
            seconds: 0,
            counts: {},
            detail: reason,
          });
          log(`bun: skipped (${reason})`);
          continue;
        }
        log(`bun: ${bun.bin}`);
        for (const step of plan.stepMap.bun) {
          log(`${step.name}: started`);
          const stepEnv = { ...childEnv, WILDBOTS_BUN: bun.bin };
          const { result, tailLines, logFile } = await executeStep("bun", step, stepEnv, 0);
          results.push(result);
          if (result.status !== "pass") {
            failed.add("bun");
            if (tailLines) {
              console.error(
                `\n--- ${result.name}: last lines (full output: ${logFile}) ---\n${tailLines}\n`,
              );
            }
            if (result.status === "interrupted") {
              interrupted = true;
              break;
            }
            if (!options.keepGoing) break;
          }
        }
        if (interrupted || (failed.has("bun") && !options.keepGoing)) break;
        continue;
      }

      let slotLease: { release: () => Promise<void> } | null = null;
      let queuedSec = 0;

      try {
        // Waiting happens here, before a step starts, so it never counts against the step's time limit.
        if (HEAVY.has(check) && (heavyLock?.mode === "flock" || heavyLock?.mode === "wrap")) {
          const qStart = now();
          const { held } =
            heavyLock.mode === "wrap"
              ? await acquireMachineLock(heavyLock.path!, options.lockTimeout, env)
              : await acquireFlockSlot(locksDir, slots, options.lockTimeout, env, heavyLock.path);
          slotLease = held;
          queuedSec = Math.max(0, (now() - qStart) / 1000);
        }

        // Defer the WebKit probe until e2e actually holds its slot so failed builds never probe.
        const steps =
          check === "e2e"
            ? planE2e(root, env, options.checkTimeout, log, { reportsDir })
            : plan.stepMap[check];

        for (const step of steps) {
          if (step.webkitContainer) webkitContainerUsed = true;
          if (steps.length > 1) log(`${step.name}: started`);
          const { result, tailLines, logFile } = await executeStep(
            check,
            step,
            { ...childEnv },
            queuedSec,
          );
          results.push(result);
          queuedSec = 0;
          if (result.status !== "pass") {
            failed.add(check);
            if (tailLines) {
              console.error(
                `\n--- ${result.name}: last lines (full output: ${logFile}) ---\n${tailLines}\n`,
              );
            }
            if (result.status === "interrupted") {
              interrupted = true;
              break;
            }
          }
        }
        if (interrupted || (failed.has(check) && !options.keepGoing)) break;
      } finally {
        await slotLease?.release();
      }
    }
  }

  const wallSeconds = Math.max(0, (now() - batteryStarted) / 1000);
  const exitCode = interrupted
    ? 130
    : results.every((r) => r.status === "pass" || r.status === "skipped")
      ? 0
      : 1;

  return finishBattery({
    results,
    warnings,
    interrupted,
    wallSeconds,
    exitCode,
    options,
    env,
    heavyLock,
    slots,
    webkitContainerUsed,
    plan,
    cache,
    logsDir,
  });
}

function finishBattery({
  results,
  warnings,
  interrupted,
  wallSeconds,
  exitCode,
  options,
  env,
  heavyLock,
  slots,
  webkitContainerUsed,
  plan,
  cache,
  logsDir,
}: {
  results: CheckResultRecord[];
  warnings: string[];
  interrupted: boolean;
  wallSeconds: number;
  exitCode: number;
  options: BatteryOptions;
  env: NodeJS.ProcessEnv;
  heavyLock: ReturnType<typeof resolveHeavyLock> | null;
  slots: number;
  webkitContainerUsed: boolean;
  plan: ReturnType<typeof buildCheckPlan>;
  cache: string;
  logsDir: string;
}): BatteryResult {
  const totalFiles = results.reduce((sum, r) => sum + (r.metrics?.selection.selectedFiles ?? 0), 0);
  const sawFiles = results.some(
    (r) =>
      r.metrics?.selection.selectedFiles !== null &&
      r.metrics?.selection.selectedFiles !== undefined,
  );
  const totalTests = results.reduce((sum, r) => sum + (r.metrics?.selection.selectedTests ?? 0), 0);
  const sawTests = results.some(
    (r) =>
      r.metrics?.selection.selectedTests !== null &&
      r.metrics?.selection.selectedTests !== undefined,
  );
  const selectedProjects = [
    ...new Set(results.flatMap((r) => r.metrics?.selection.selectedProjects ?? [])),
  ].sort();

  const environment = buildEnvironmentInfo({
    platform: options.platform ?? process.platform,
    ci: Boolean(env.CI),
    lockMode: heavyLock?.mode ?? null,
    heavySlots: slots,
    webkitContainerUsed,
  });
  const selection = buildSelectionBreadth(plan.names, undefined, {
    selectedFiles: sawFiles ? totalFiles : null,
    selectedTests: sawTests ? totalTests : null,
    selectedProjects,
  });

  const preliminarySummary = buildMachineSummary({
    runner: "check-all",
    results,
    warnings,
    interrupted,
    wallSeconds,
    environment,
    selection,
    exitCode,
  });

  let comparison = null;
  if (options.baselinePath) {
    const explicitBaseline = loadMachineSummary(options.baselinePath);
    if (explicitBaseline) {
      comparison = compareRunWithBaseline(preliminarySummary, explicitBaseline, {
        baselinePath: options.baselinePath,
      });
    } else {
      warnings.push(
        `baseline summary at ${options.baselinePath} could not be loaded; skipping comparison.`,
      );
    }
  } else {
    const found = findLatestComparableBaseline(cache, preliminarySummary);
    if (found) {
      comparison = compareRunWithBaseline(preliminarySummary, found.summary, {
        baselinePath: found.path,
      });
    }
  }

  const summary = buildMachineSummary({
    runner: "check-all",
    results,
    warnings,
    interrupted,
    wallSeconds,
    environment,
    selection,
    exitCode,
    comparison,
    generatedAt: preliminarySummary.generatedAt,
  });

  const summaryPath = join(logsDir, "summary.json");
  mkdirSync(dirname(summaryPath), { recursive: true });
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  if (options.summaryJsonPath) {
    mkdirSync(dirname(options.summaryJsonPath), { recursive: true });
    writeFileSync(options.summaryJsonPath, `${JSON.stringify(summary, null, 2)}\n`, "utf8");
  }
  persistRunHistory(cache, summary);

  return {
    results,
    warnings: summary.warnings,
    interrupted,
    wallSeconds,
    summary,
    summaryPath,
    logsDir,
  };
}
