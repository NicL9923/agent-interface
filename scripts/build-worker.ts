import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { brotliCompress as brotliCallback, constants, gzip as gzipCallback } from "node:zlib";
import { checkBundleBudget, type BundleBudgetLimit } from "./check-bundle-budget.ts";
import { precachePlan, type BuildManifestEntry } from "./precache-plan.ts";

const brotliCompress = promisify(brotliCallback);
const gzip = promisify(gzipCallback);
const COMPRESSIBLE_EXT = /\.(js|css|html|svg)$/i;
const COMPRESSED_VARIANT = /\.(br|gz)$/i;
const COMPRESS_MIN_BYTES = 1024;

export async function collectClientFiles(directory: string): Promise<string[]> {
  const found: string[] = [];
  async function walk(dir: string): Promise<void> {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const file = join(dir, entry.name);
      // Vite's manifest is build input for the plan below, not something to serve or cache.
      if (entry.isDirectory()) {
        if (entry.name !== ".vite") await walk(file);
      } else if (
        entry.name !== "sw.js" &&
        !entry.name.endsWith(".map") &&
        !COMPRESSED_VARIANT.test(entry.name)
      ) {
        found.push(file);
      }
    }
  }
  await walk(directory);
  found.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return found;
}

export async function precompressClient(files: readonly string[]): Promise<number> {
  let count = 0;
  await Promise.all(
    files.map(async (file) => {
      if (!COMPRESSIBLE_EXT.test(file)) return;
      const raw = await readFile(file);
      if (raw.byteLength <= COMPRESS_MIN_BYTES) {
        await Promise.all([rm(`${file}.br`, { force: true }), rm(`${file}.gz`, { force: true })]);
        return;
      }
      const [br, gz] = await Promise.all([
        brotliCompress(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: 11 } }),
        gzip(raw, { level: 9 }),
      ]);
      await Promise.all([writeFile(`${file}.br`, br), writeFile(`${file}.gz`, gz)]);
      count++;
    }),
  );
  return count;
}

const isEntrypoint = Boolean(
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url),
);

if (isEntrypoint) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const output = join(root, "dist/client");
  const files = await collectClientFiles(output);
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
  let manifestRaw: string;
  let fromViteDir = false;
  try {
    manifestRaw = await readFile(viteManifestPath, "utf8");
    fromViteDir = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
    manifestRaw = await readFile(preservedManifestPath, "utf8");
  }
  const manifest = JSON.parse(manifestRaw) as Record<string, BuildManifestEntry>;
  const budgetConfig = JSON.parse(
    await readFile(join(root, "scripts/bundle-budget.json"), "utf8"),
  ) as { targets: Record<string, BundleBudgetLimit> };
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
  const slash = (list: readonly string[]): string => JSON.stringify(list.map((name) => "/" + name));
  const worker = template
    .replace("__BUILD_ID__", version)
    .replace("__PRECACHE__", slash(plan.install))
    .replace("__WARM__", slash(plan.warm))
    .replace("__ON_DEMAND__", slash(plan.onDemand));
  const swPath = join(output, "sw.js");
  await writeFile(swPath, worker);
  const compressed = await precompressClient([...files, swPath]);
  console.log(
    `Built service worker ${version} with ${plan.install.length} installed files, ${plan.warm.length} cached in the background, ${plan.onDemand.length} on first use and ${plan.network.length} never cached; precompressed ${compressed} files.${entryBudget ? ` Entry gzip closure: ${(entryBudget.totalBytes / 1024).toFixed(2)} KiB (${budgetResults.length} budgets checked).` : ""}`,
  );
}
