import { spawn, type ChildProcess } from "node:child_process";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { stripVTControlCharacters } from "node:util";

// All seven checks own their prerequisites. None consumes another check's output;
// running typecheck alongside build:client avoids running tsrs --noEmit twice.
export const FAST_CHECKS = [
  "lint",
  "format:check",
  "typecheck",
  "build:client",
  "test",
  "check:docs",
  "knip",
];

interface CheckResult {
  name: string;
  ok: boolean;
  reason: string;
  durationMs: number;
  output: string;
}

const formatSeconds = (ms: number): string => `${(ms / 1000).toFixed(2)}s`;
const VITEST_SUMMARY_LINE = /^\s*(?:Test Files|Tests|Snapshots|Start at|Duration|Errors)\s+/;

export function parseSelectedChecks(
  argv: readonly string[],
  allChecks: readonly string[] = FAST_CHECKS,
): string[] {
  const skipped = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    let rawValue: string | undefined;
    if (arg === "--skip") {
      rawValue = argv[++i];
    } else if (arg.startsWith("--skip=")) {
      rawValue = arg.slice("--skip=".length);
    } else {
      throw new Error(`Unknown argument: ${arg}. Use --skip <check>.`);
    }
    if (!rawValue) throw new Error("--skip requires a check name.");
    for (const name of rawValue.split(",")) {
      if (!allChecks.includes(name)) {
        throw new Error(`Unknown check "${name}". Expected one of: ${allChecks.join(", ")}.`);
      }
      skipped.add(name);
    }
  }
  const selected = allChecks.filter((name) => !skipped.has(name));
  if (selected.length === 0) throw new Error("At least one check must remain selected.");
  return selected;
}

export function extractVitestSummary(output: string): string[] {
  if (!output) return [];
  const lines = stripVTControlCharacters(output).replace(/\r/g, "\n").split("\n");
  let start = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (line !== undefined && /^\s*Test Files\s+/.test(line)) {
      start = i;
      break;
    }
  }
  if (start === -1) return [];
  const summary: string[] = [];
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || !VITEST_SUMMARY_LINE.test(line)) break;
    summary.push(line.trimEnd());
  }
  return summary;
}

export function formatParallelSummary(results: readonly CheckResult[]): string {
  const nameWidth = Math.max("Check".length, ...results.map((r) => r.name.length));
  const durationWidth = Math.max(
    "Duration".length,
    ...results.map((r) => formatSeconds(r.durationMs).length),
  );
  const header = `${"Check".padEnd(nameWidth)}  Status  ${"Duration".padStart(durationWidth)}`;
  const divider = `${"-".repeat(nameWidth)}  ------  ${"-".repeat(durationWidth)}`;
  const rows = results.map((r) => {
    const status = r.ok ? "PASS  " : "FAIL  ";
    return `${r.name.padEnd(nameWidth)}  ${status}  ${formatSeconds(r.durationMs).padStart(durationWidth)}`;
  });
  const failed = results.filter((r) => !r.ok);
  const totalMs = Math.max(0, ...results.map((r) => r.durationMs));
  const footer =
    failed.length === 0
      ? `All ${results.length} checks passed in ${formatSeconds(totalMs)}.`
      : `${failed.length} of ${results.length} checks failed: ${failed.map((r) => r.name).join(", ")}.`;
  return [header, divider, ...rows, "", footer].join("\n");
}

export async function runParallelChecks({
  checks = FAST_CHECKS,
  spawnImpl = spawn,
  now = () => performance.now(),
  writeStdout = (text: string) => {
    process.stdout.write(text);
  },
  writeStderr = (text: string) => {
    process.stderr.write(text);
  },
  outputGraceMs = 5_000,
}: {
  checks?: readonly string[] | undefined;
  spawnImpl?: typeof spawn | undefined;
  now?: (() => number) | undefined;
  writeStdout?: ((text: string) => void) | undefined;
  writeStderr?: ((text: string) => void) | undefined;
  /** How long to wait for output a check's leftover processes still hold open. */
  outputGraceMs?: number | undefined;
} = {}): Promise<number> {
  const results = await Promise.all(
    checks.map(
      (name) =>
        new Promise<CheckResult>((resolveRun) => {
          const startedAt = now();
          let output = "";
          let settled = false;
          let grace: ReturnType<typeof setTimeout> | undefined;
          const finish = (outcome: { ok: boolean; reason: string }): void => {
            if (settled) return;
            settled = true;
            clearTimeout(grace);
            resolveRun({
              name,
              durationMs: Math.max(0, now() - startedAt),
              output,
              ...outcome,
            });
          };
          const child: ChildProcess = spawnImpl("pnpm", ["run", name], {
            stdio: ["ignore", "pipe", "pipe"],
            shell: false,
          });
          child.stdout?.on("data", (chunk: Buffer | string) => {
            output += chunk.toString();
          });
          child.stderr?.on("data", (chunk: Buffer | string) => {
            output += chunk.toString();
          });
          child.on("error", (error: Error) => {
            finish({ ok: false, reason: error.message });
          });
          const report = (code: number | null, signal: NodeJS.Signals | null): void => {
            if (code === 0) finish({ ok: true, reason: "exit 0" });
            else finish({ ok: false, reason: signal ? `signal ${signal}` : `exit ${code}` });
          };
          // "exit" can come before the last output has been read; "close" cannot. A process the
          // check left running can hold the output open for good, so the wait has a limit.
          child.on("close", report);
          child.on("exit", (code, signal) => {
            grace = setTimeout(() => {
              child.stdout?.destroy();
              child.stderr?.destroy();
              output +=
                "\n(A process this check started is still running, so output may be missing.)\n";
              report(code, signal);
            }, outputGraceMs);
          });
        }),
    ),
  );

  writeStdout(`${formatParallelSummary(results)}\n`);

  const passedTest = results.find((item) => item.name === "test" && item.ok);
  if (passedTest) {
    const vitestLines = extractVitestSummary(passedTest.output);
    if (vitestLines.length > 0) {
      writeStdout(`\n${vitestLines.join("\n")}\n`);
    }
  }

  const failed = results.filter((r) => !r.ok);
  for (const item of failed) {
    writeStderr(
      `\n--- FAIL: ${item.name} (${item.reason}, ${formatSeconds(item.durationMs)}) ---\n`,
    );
    if (item.output) {
      writeStderr(item.output.endsWith("\n") ? item.output : `${item.output}\n`);
    } else {
      writeStderr("(no output)\n");
    }
    writeStderr(`--- END: ${item.name} ---\n`);
  }

  return failed.length > 0 ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const checks = parseSelectedChecks(process.argv.slice(2));
    process.exitCode = await runParallelChecks({ checks });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 2;
  }
}
