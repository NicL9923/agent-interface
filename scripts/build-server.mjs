import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { asciiBundle } from "./ascii-bundle.mjs";
import { ensurePinnedBun } from "./pinned-bun.mjs";

const root = new URL("../", import.meta.url);
const outdir = new URL("dist/server/", root);

let bun;
try {
  bun = await ensurePinnedBun({ root: fileURLToPath(root) });
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

rmSync(outdir, { recursive: true, force: true });

const build = spawnSync(
  bun,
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
