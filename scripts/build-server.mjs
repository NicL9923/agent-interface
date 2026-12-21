import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { asciiBundle } from "./ascii-bundle.mjs";

const root = new URL("../", import.meta.url);
const outdir = new URL("dist/server/", root);
const pin = readFileSync(new URL(".bun-version", root), "utf8").trim();

const probe = spawnSync("bun", ["--version"], {
  cwd: root,
  encoding: "utf8",
  timeout: 5000,
});
if (probe.error?.code === "ENOENT") {
  console.error(`Bun is missing from PATH. Install Bun ${pin} and add its directory to PATH.`);
  process.exit(1);
}
if (probe.error) throw probe.error;
if (probe.status !== 0) {
  if (probe.stderr) process.stderr.write(probe.stderr);
  process.exit(probe.status ?? 1);
}
const actual = probe.stdout.trim();
if (actual !== pin) {
  console.error(`Expected Bun ${pin} (from .bun-version), found ${actual}.`);
  process.exit(1);
}

rmSync(outdir, { recursive: true, force: true });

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
    // JavaScriptCore keeps every loaded module's source resident, so a smaller bundle is less idle memory.
    "--minify",
    // Stack traces, logs, and error tags read function and class names.
    "--keep-names",
  ],
  { cwd: root, stdio: "inherit" },
);

if (build.error?.code === "ENOENT") {
  console.error(`Bun is missing from PATH. Install Bun ${pin} and add its directory to PATH.`);
  process.exit(1);
}
if (build.error) throw build.error;
if (build.status !== 0) process.exit(build.status ?? 1);

// One non-ASCII character makes JavaScriptCore hold the whole bundle's source as UTF-16.
for (const name of readdirSync(outdir).filter((file) => file.endsWith(".js"))) {
  const file = new URL(name, outdir);
  const mapFile = new URL(`${name}.map`, outdir);
  const code = readFileSync(file, "utf8");
  let map;
  try {
    map = JSON.parse(readFileSync(mapFile, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const ascii = asciiBundle(code, map);
  if (!ascii.escaped) continue;
  writeFileSync(file, ascii.code);
  if (ascii.map) writeFileSync(mapFile, JSON.stringify(ascii.map));
}
