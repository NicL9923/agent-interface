/**
 * Check selection, step planning, and podman container command construction.
 */

import { dirname, join, resolve } from "node:path";
import { FAST_CHECKS } from "../../../scripts/check-parallel.ts";
import { findPodman, playwrightImage, webkitFailure, type ResolvedBun } from "./prerequisites.ts";
import {
  CHECKS,
  CONTAINER_NODE_CHECK,
  CONTAINER_PIDS_LIMIT,
  FAST_CHECK_NAMES,
  FAST_PARALLEL,
  Refusal,
  type CheckName,
  type CheckStep,
  type SelectionBreadth,
} from "./types.ts";

for (const script of FAST_CHECKS) {
  const mapped = FAST_CHECK_NAMES[script];
  if (!mapped || !CHECKS.includes(mapped)) {
    throw new Error(`check-all CHECKS is missing FAST_CHECKS script ${JSON.stringify(script)}`);
  }
}

export function selectChecks({
  only,
  skip,
}: { only?: string | undefined; skip?: string | undefined } = {}): CheckName[] {
  const parseList = (raw?: string): string[] =>
    raw
      ? raw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  const onlyList = parseList(only);
  const skipList = parseList(skip);
  for (const name of [...onlyList, ...skipList]) {
    if (!(CHECKS as readonly string[]).includes(name)) {
      throw new Refusal(
        `Unknown check ${JSON.stringify(name)}. Choose from: ${CHECKS.join(", ")}.`,
      );
    }
  }
  const base = onlyList.length ? CHECKS.filter((c) => onlyList.includes(c)) : [...CHECKS];
  return base.filter((c) => !skipList.includes(c));
}

export function buildSelectionBreadth(
  selectedChecks: readonly CheckName[],
  allChecks: readonly string[] = CHECKS,
  extras: {
    selectedFiles?: number | null;
    selectedTests?: number | null;
    selectedProjects?: readonly string[];
    shard?: string | null;
  } = {},
): SelectionBreadth {
  const selectedSet = new Set<string>(selectedChecks);
  const skippedChecks = allChecks.filter((c) => !selectedSet.has(c));
  const shard = extras.shard ?? null;
  const scope = shard ? "sharded" : skippedChecks.length === 0 ? "full" : "filtered";
  return {
    scope,
    totalKnownChecks: allChecks.length,
    selectedChecks: [...selectedChecks],
    skippedChecks,
    selectedFiles: extras.selectedFiles ?? null,
    selectedTests: extras.selectedTests ?? null,
    selectedProjects: extras.selectedProjects ? [...extras.selectedProjects] : [],
    shard,
  };
}

export interface ContainerCommandOptions {
  env?: Readonly<Record<string, string | undefined>> | undefined;
  mounts?: readonly string[] | undefined;
}

export function containerCommand(
  podman: string,
  root: string,
  image: string,
  name: string,
  timeoutSec: number,
  argv: readonly string[],
  options: ContainerCommandOptions = {},
): string[] {
  const mountArgs: string[] = [];
  const resolvedRoot = resolve(root);
  const seenMounts = new Set<string>([resolvedRoot]);
  for (const mountDir of options.mounts ?? []) {
    const resolvedMount = resolve(mountDir);
    if (seenMounts.has(resolvedMount)) continue;
    // Skip paths already inside the root mount so podman never gets overlapping bind mounts.
    if (resolvedMount.startsWith(`${resolvedRoot}/`)) continue;
    seenMounts.add(resolvedMount);
    mountArgs.push("-v", `${resolvedMount}:${resolvedMount}`);
  }

  const envArgs: string[] = [];
  for (const [key, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) continue;
    envArgs.push("-e", `${key}=${value}`);
  }

  return [
    podman,
    "run",
    "--rm",
    "--init",
    "--name",
    name,
    `--timeout=${Math.trunc(timeoutSec) + 60}`,
    "--userns=keep-id",
    "--security-opt",
    "label=disable",
    "--ipc=host",
    `--pids-limit=${CONTAINER_PIDS_LIMIT}`,
    "-v",
    `${root}:${root}`,
    ...mountArgs,
    // Playwright's image can ship an older Node than package.json allows, so the host's checked one runs instead.
    "-v",
    `${process.execPath}:/usr/local/bin/node:ro`,
    "-w",
    root,
    "-e",
    "HOME=/tmp",
    "-e",
    "NO_COLOR",
    ...envArgs,
    image,
    "sh",
    "-c",
    'node --input-type=module -e "$1" && shift && exec "$@"',
    "check-all-container",
    CONTAINER_NODE_CHECK,
    ...argv,
  ];
}

export interface PlanE2eOptions {
  reportsDir?: string | undefined;
}

export function planE2e(
  root: string,
  env: NodeJS.ProcessEnv,
  checkTimeout: number,
  log: (msg: string) => void,
  options: PlanE2eOptions = {},
): CheckStep[] {
  const failure = webkitFailure(root, env);
  const reportsDir = options.reportsDir;
  if (failure === null) {
    const reportPath = reportsDir ? join(reportsDir, "e2e.json") : undefined;
    return [
      {
        name: "e2e",
        check: "e2e",
        argv: ["pnpm", "run", "test:e2e"],
        container: null,
        reportKind: reportPath ? "playwright" : undefined,
        reportPath,
        env: reportPath ? { PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath } : undefined,
        webkitContainer: false,
        projects: ["chromium", "webkit"],
      },
    ];
  }
  const podman = findPodman(env);
  if (!podman) {
    throw new Refusal(
      `WebKit cannot start on this host: ${failure.replace(/\.$/, "")}. podman is not on PATH to run it in Playwright's container, and check-all does not skip WebKit. Fix: install podman (on Fedora, sudo dnf install podman), or give the host what WebKit needs (pnpm exec playwright install webkit, and on Debian or Ubuntu sudo pnpm exec playwright install-deps webkit).`,
    );
  }
  const image = playwrightImage(root);
  const container = `check-all-webkit-${process.pid}`;
  log(
    `e2e: WebKit cannot start on this host: ${failure.replace(/\.$/, "")}. Chromium runs here and WebKit in ${image} under podman.`,
  );
  const chromiumReport = reportsDir ? join(reportsDir, "e2e-chromium.json") : undefined;
  const webkitReport = reportsDir ? join(reportsDir, "e2e-webkit.json") : undefined;
  const webkitEnv = webkitReport ? { PLAYWRIGHT_JSON_OUTPUT_FILE: webkitReport } : undefined;
  const webkitMounts = webkitReport ? [dirname(webkitReport)] : undefined;
  return [
    {
      name: "e2e:chromium",
      check: "e2e",
      argv: ["pnpm", "run", "test:e2e", "--project=chromium"],
      container: null,
      reportKind: chromiumReport ? "playwright" : undefined,
      reportPath: chromiumReport,
      env: chromiumReport ? { PLAYWRIGHT_JSON_OUTPUT_FILE: chromiumReport } : undefined,
      webkitContainer: false,
      projects: ["chromium"],
    },
    {
      name: "e2e:webkit (podman)",
      check: "e2e",
      argv: containerCommand(
        podman,
        root,
        image,
        container,
        checkTimeout,
        ["./node_modules/.bin/playwright", "test", "--project=webkit"],
        { env: webkitEnv, mounts: webkitMounts },
      ),
      container: [podman, container],
      reportKind: webkitReport ? "playwright" : undefined,
      reportPath: webkitReport,
      webkitContainer: true,
      projects: ["webkit"],
    },
  ];
}

export interface CheckPlan {
  names: CheckName[];
  fastNames: CheckName[];
  sequentialNames: CheckName[];
  stepMap: Record<CheckName, CheckStep[]>;
}

export function buildCheckPlan(
  names: readonly CheckName[],
  { bun, reportsDir }: { bun: ResolvedBun | null; reportsDir: string },
): CheckPlan {
  const skipBuildTypecheck = names.includes("typecheck") && names.includes("build");
  const testReportPath = join(reportsDir, "test.json");
  const commands: Record<Exclude<CheckName, "bun" | "e2e">, string[]> = {
    typecheck: ["pnpm", "run", "typecheck"],
    lint: ["pnpm", "run", "lint"],
    format: ["pnpm", "run", "format:check"],
    knip: ["pnpm", "run", "knip"],
    docs: ["pnpm", "run", "check:docs"],
    test: [
      "pnpm",
      "run",
      "test",
      "--reporter=default",
      "--reporter=json",
      `--outputFile=${testReportPath}`,
    ],
    build: ["pnpm", "run", skipBuildTypecheck ? "build:client" : "build"],
  };

  const stepMap: Record<CheckName, CheckStep[]> = {
    typecheck: [
      { name: "typecheck", check: "typecheck", argv: commands.typecheck, container: null },
    ],
    lint: [{ name: "lint", check: "lint", argv: commands.lint, container: null }],
    format: [{ name: "format", check: "format", argv: commands.format, container: null }],
    knip: [{ name: "knip", check: "knip", argv: commands.knip, container: null }],
    docs: [{ name: "docs", check: "docs", argv: commands.docs, container: null }],
    build: [{ name: "build", check: "build", argv: commands.build, container: null }],
    test: [
      {
        name: "test",
        check: "test",
        argv: commands.test,
        container: null,
        reportKind: "vitest",
        reportPath: testReportPath,
      },
    ],
    bun: bun?.bin
      ? [
          {
            name: "bun:build",
            check: "bun",
            argv: ["pnpm", "run", "build:server:bun"],
            container: null,
          },
          {
            name: "bun:check",
            check: "bun",
            argv: [
              "node",
              "scripts/bun-service-check.mjs",
              ...(names.includes("build") ? [] : ["--server-only"]),
              bun.bin,
            ],
            container: null,
          },
          {
            name: "bun:smoke",
            check: "bun",
            argv: ["pnpm", "run", "smoke:bun"],
            container: null,
          },
        ]
      : [],
    e2e: [],
  };

  return {
    names: [...names],
    fastNames: names.filter((check) => FAST_PARALLEL.has(check)),
    sequentialNames: names.filter((check) => !FAST_PARALLEL.has(check)),
    stepMap,
  };
}
