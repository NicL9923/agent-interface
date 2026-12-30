import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { BuildManifestEntry } from "./precache-plan.ts";

export interface BundleBudgetLimit {
  maxJsGzipBytes?: number | undefined;
  maxCssGzipBytes?: number | undefined;
  maxTotalGzipBytes?: number | undefined;
}

export interface BundleClosureMeasurement {
  key: string;
  jsBytes: number;
  cssBytes: number;
  totalBytes: number;
  files: string[];
}

/**
 * Collects all static JS and CSS files reachable from `entryKey` in Vite's build manifest.
 */
export function closureFiles(
  manifest: Record<string, BuildManifestEntry>,
  entryKey: string,
): string[] {
  const seenKeys = new Set<string>();
  const files = new Set<string>();
  const visit = (key: string): void => {
    const entry = manifest[key];
    if (seenKeys.has(key) || !entry) return;
    seenKeys.add(key);
    if (entry.file) files.add(entry.file);
    for (const css of entry.css ?? []) files.add(css);
    for (const next of entry.imports ?? []) visit(next);
  };
  visit(entryKey);
  return [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/**
 * Measures gzipped JS, CSS, and total byte sizes for each manifest entry's static import closure.
 */
export function measureBundleClosures(
  manifest: Record<string, BuildManifestEntry>,
  readBuffer: (file: string) => Uint8Array,
  keys: string[],
): BundleClosureMeasurement[] {
  const gzipCache = new Map<string, number>();
  const gzipBytesOf = (file: string): number => {
    const cached = gzipCache.get(file);
    if (cached !== undefined) return cached;
    const size = gzipSync(readBuffer(file)).length;
    gzipCache.set(file, size);
    return size;
  };

  return keys.map((key) => {
    if (!manifest[key]) {
      throw new Error(`Bundle budget target "${key}" was not found in Vite's build manifest.`);
    }
    const files = closureFiles(manifest, key);
    let jsBytes = 0;
    let cssBytes = 0;
    for (const file of files) {
      if (file.endsWith(".js")) jsBytes += gzipBytesOf(file);
      else if (file.endsWith(".css")) cssBytes += gzipBytesOf(file);
    }
    return {
      key,
      jsBytes,
      cssBytes,
      totalBytes: jsBytes + cssBytes,
      files,
    };
  });
}

const formatKiB = (bytes: number): string => `${(bytes / 1024).toFixed(2)} KiB (${bytes} B)`;
const LIMIT_KEYS = new Set(["maxJsGzipBytes", "maxCssGzipBytes", "maxTotalGzipBytes"]);

function validateBudgets(
  budgets: Record<string, BundleBudgetLimit>,
): [string, BundleBudgetLimit][] {
  if (!budgets || typeof budgets !== "object" || Array.isArray(budgets)) {
    throw new Error("Bundle budget configuration must be an object.");
  }
  const entries = Object.entries(budgets);
  if (!entries.length) {
    throw new Error("Bundle budget configuration has no targets.");
  }
  for (const [key, limits] of entries) {
    if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
      throw new Error(
        `Bundle budget target "${key}" must be an object of positive integer limits.`,
      );
    }
    const record = limits as Record<string, unknown>;
    const keys = Object.keys(record);
    for (const field of keys) {
      if (!LIMIT_KEYS.has(field)) {
        throw new Error(`Bundle budget target "${key}" has unknown limit field "${field}".`);
      }
      const value = record[field];
      if (typeof value !== "number" || !Number.isInteger(value) || value <= 0) {
        throw new Error(
          `Bundle budget target "${key}" limit "${field}" must be a positive finite integer, got ${JSON.stringify(value)}.`,
        );
      }
    }
    if (!keys.length) {
      throw new Error(`Bundle budget target "${key}" must define at least one limit.`);
    }
  }
  return entries;
}

/**
 * Verifies every budgeted manifest entry's static closure stays within its gzip ceilings.
 */
export function checkBundleBudget({
  manifest,
  readBuffer,
  budgets,
}: {
  manifest: Record<string, BuildManifestEntry>;
  readBuffer: (file: string) => Uint8Array;
  budgets: Record<string, BundleBudgetLimit>;
}): BundleClosureMeasurement[] {
  const entries = validateBudgets(budgets);
  const measurements = measureBundleClosures(
    manifest,
    readBuffer,
    entries.map(([key]) => key),
  );
  const failures: string[] = [];

  for (const measured of measurements) {
    const limits = budgets[measured.key];
    if (!limits) continue;
    if (limits.maxJsGzipBytes !== undefined && measured.jsBytes > limits.maxJsGzipBytes) {
      failures.push(
        `${measured.key} JS gzip ${formatKiB(measured.jsBytes)} exceeds budget ${formatKiB(limits.maxJsGzipBytes)} (+${measured.jsBytes - limits.maxJsGzipBytes} B)`,
      );
    }
    if (limits.maxCssGzipBytes !== undefined && measured.cssBytes > limits.maxCssGzipBytes) {
      failures.push(
        `${measured.key} CSS gzip ${formatKiB(measured.cssBytes)} exceeds budget ${formatKiB(limits.maxCssGzipBytes)} (+${measured.cssBytes - limits.maxCssGzipBytes} B)`,
      );
    }
    if (limits.maxTotalGzipBytes !== undefined && measured.totalBytes > limits.maxTotalGzipBytes) {
      failures.push(
        `${measured.key} total gzip ${formatKiB(measured.totalBytes)} exceeds budget ${formatKiB(limits.maxTotalGzipBytes)} (+${measured.totalBytes - limits.maxTotalGzipBytes} B)`,
      );
    }
  }

  if (failures.length > 0) {
    throw new Error(`Bundle gzip budget exceeded:\n- ${failures.join("\n- ")}`);
  }

  return measurements;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../", import.meta.url));
  const distDir = join(root, "dist/client");
  let manifestRaw: string;
  try {
    manifestRaw = readFileSync(join(distDir, ".vite/manifest.json"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") throw error;
    manifestRaw = readFileSync(join(root, "dist/client-manifest.json"), "utf8");
  }
  const manifest = JSON.parse(manifestRaw) as Record<string, BuildManifestEntry>;
  const config = JSON.parse(readFileSync(join(root, "scripts/bundle-budget.json"), "utf8")) as {
    targets: Record<string, BundleBudgetLimit>;
  };
  const results = checkBundleBudget({
    manifest,
    readBuffer: (file) => readFileSync(join(distDir, file)),
    budgets: config.targets,
  });
  for (const item of results) {
    const max = config.targets[item.key]?.maxTotalGzipBytes;
    console.log(
      `[bundle-budget] ${item.key}: total=${formatKiB(item.totalBytes)} (js=${item.jsBytes} B, css=${item.cssBytes} B, limit=${max} B)`,
    );
  }
}
