import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const build = spawnSync(
  "bun",
  [
    "build",
    "src/server/index.ts",
    "src/server/terminal-host.ts",
    "--outdir",
    "dist/server",
    "--target",
    "bun",
    "--sourcemap=linked",
  ],
  { cwd: root, stdio: "inherit" },
);

if (build.error?.code === "ENOENT") {
  const pin = readFileSync(new URL(".bun-version", root), "utf8").trim();
  console.error(`Bun is missing from PATH. Install Bun ${pin} and add its directory to PATH.`);
  process.exit(1);
}
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);
