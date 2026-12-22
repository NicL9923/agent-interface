import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";

// All six checks own their prerequisites. None consumes another check's output;
// running typecheck alongside build:client avoids running tsrs --noEmit twice.
export const FAST_CHECKS = [
  "lint",
  "format:check",
  "typecheck",
  "build:client",
  "test",
  "check:docs",
];

const formatSeconds = (ms) => `${(ms / 1000).toFixed(2)}s`;

export function formatParallelSummary(results) {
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
  writeStdout = (text) => process.stdout.write(text),
  writeStderr = (text) => process.stderr.write(text),
} = {}) {
  const results = await Promise.all(
    checks.map(
      (name) =>
        new Promise((resolveRun) => {
          const startedAt = now();
          let output = "";
          let settled = false;
          const finish = (outcome) => {
            if (settled) return;
            settled = true;
            resolveRun({
              name,
              durationMs: Math.max(0, now() - startedAt),
              output,
              ...outcome,
            });
          };
          const child = spawnImpl("pnpm", ["run", name], {
            stdio: ["ignore", "pipe", "pipe"],
            shell: false,
          });
          child.stdout?.on("data", (chunk) => {
            output += chunk.toString();
          });
          child.stderr?.on("data", (chunk) => {
            output += chunk.toString();
          });
          child.on("error", (error) => {
            finish({ ok: false, reason: error.message });
          });
          child.on("exit", (code, signal) => {
            if (code === 0) finish({ ok: true, reason: "exit 0" });
            else finish({ ok: false, reason: signal ? `signal ${signal}` : `exit ${code}` });
          });
        }),
    ),
  );

  writeStdout(`${formatParallelSummary(results)}\n`);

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
  process.exitCode = await runParallelChecks();
}
