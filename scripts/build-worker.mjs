import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { precachePlan } from "./precache-plan.mjs";
import { checkBundleBudget } from "./check-bundle-budget.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = join(root, "dist/client");
const files = [];
async function collect(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = join(directory, entry.name);
    // Vite's manifest is build input for the plan below, not something to serve or cache.
    if (entry.isDirectory()) {
      if (entry.name !== ".vite") await collect(file);
    } else if (entry.name !== "sw.js" && !entry.name.endsWith(".map")) files.push(file);
  }
}
await collect(output);
files.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
const hash = createHash("sha256");
for (const file of files) {
  hash.update(relative(output, file));
  hash.update(await readFile(file));
}
const template = await readFile(join(root, "scripts/service-worker.js"), "utf8");
hash.update(template);
const version = hash.digest("hex").slice(0, 16);
const names = files.map((file) => relative(output, file).split("\\").join("/"));
const viteManifestPath = join(output, ".vite/manifest.json");
const preservedManifestPath = join(root, "dist/client-manifest.json");
let manifestRaw;
let fromViteDir = false;
try {
  manifestRaw = await readFile(viteManifestPath, "utf8");
  fromViteDir = true;
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
  manifestRaw = await readFile(preservedManifestPath, "utf8");
}
const manifest = JSON.parse(manifestRaw);
const budgetConfig = JSON.parse(await readFile(join(root, "scripts/bundle-budget.json"), "utf8"));
const budgetResults = checkBundleBudget({
  manifest,
  readBuffer: (file) => readFileSync(join(output, file)),
  budgets: budgetConfig.targets,
});
const entryBudget = budgetResults.find((item) => item.key === "index.html");
const plan = precachePlan(manifest, names);
// The cached shell runs boot.js before anything else, so the worker must install the two together.
if (!plan.install.includes("boot.js"))
  throw new Error("boot.js is not in the files the worker installs with the shell.");
// Preserve Vite's manifest outside dist/client/ so subsequent checks remain idempotent,
// while removing dist/client/.vite/ so it is never served publicly.
if (fromViteDir) {
  await writeFile(preservedManifestPath, manifestRaw);
}
await rm(join(output, ".vite"), { recursive: true, force: true });
const slash = (list) => JSON.stringify(list.map((name) => "/" + name));
const worker = template
  .replace("__BUILD_ID__", version)
  .replace("__PRECACHE__", slash(plan.install))
  .replace("__WARM__", slash(plan.warm))
  .replace("__ON_DEMAND__", slash(plan.onDemand));
await writeFile(join(output, "sw.js"), worker);
console.log(
  `Built service worker ${version} with ${plan.install.length} installed files, ${plan.warm.length} cached in the background, ${plan.onDemand.length} on first use and ${plan.network.length} never cached.${entryBudget ? ` Entry gzip closure: ${(entryBudget.totalBytes / 1024).toFixed(2)} KiB (${budgetResults.length} budgets checked).` : ""}`,
);
