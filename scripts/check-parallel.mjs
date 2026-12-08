import { spawn } from "node:child_process";
import { resolve } from "node:path";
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = await Promise.allSettled(
    FAST_CHECKS.map(
      (name) =>
        new Promise((resolveRun, reject) => {
          const child = spawn("pnpm", ["run", name], { stdio: "inherit", shell: false });
          child.on("error", reject);
          child.on("exit", (code, signal) => {
            console.log(`check ${name}: ${signal || code}`);
            if (code === 0) resolveRun();
            else reject(new Error(`${name} failed with ${signal || code}`));
          });
        }),
    ),
  );
  for (const result of results) {
    if (result.status === "rejected") console.error(result.reason);
  }
  process.exitCode = results.some((result) => result.status === "rejected") ? 1 : 0;
}
