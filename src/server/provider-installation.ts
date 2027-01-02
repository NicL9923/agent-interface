import { constants } from "node:fs";
import { access, open, readFile, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

// A native self-updater operates on the installation that owns the executable.
// Wrappers, package manager links and copies elsewhere must stay under their own manager.
export async function isStandaloneBinary(
  path: string,
  relative: string,
  home = process.env.HOME || homedir(),
) {
  const root = await realpath(home).catch(() => home);
  if (path !== join(root, relative)) return false;
  try {
    await access(dirname(path), constants.W_OK);
    await access(path, constants.X_OK | constants.W_OK);
    const file = await open(path, "r");
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(4), 0, 4, 0);
      return (
        bytesRead === 4 &&
        ["7f454c46", "cffaedfe", "feedfacf", "cafebabe", "cafebabf"].includes(
          buffer.toString("hex"),
        )
      );
    } finally {
      await file.close();
    }
  } catch {
    return false;
  }
}

export function codexInstallHome(resolved: string) {
  return /^(.*\/\.codex)\/packages\/standalone\/releases\/[^/]+\/bin\/codex$/.exec(resolved)?.[1];
}

export async function claudeChannel() {
  const directory = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  try {
    const settings = JSON.parse(await readFile(join(directory, "settings.json"), "utf8")) as {
      autoUpdatesChannel?: unknown;
    };
    return settings.autoUpdatesChannel === "stable" ? "stable" : "latest";
  } catch {
    return "latest";
  }
}

export interface InstallStrategy {
  canUpdate: boolean;
  installKind: "native" | "standalone" | "npm_prefix" | "npm_global" | "manual";
  commandPath?: string;
  resolvedPath?: string;
  prefixDir?: string;
  manualCommand?: string;
}

// npm 12 skips the postinstall that links the native binary unless explicitly allowed.
const nativeLaunchers = new Set(["@anthropic-ai/claude-code", "@opencode/cli"]);
async function allowLauncherScript(prefixDir: string, pkg: string): Promise<void> {
  const path = join(prefixDir, "package.json");
  const manifest: { allowScripts?: Record<string, boolean> } = await readFile(path, "utf8").then(
    (text) => JSON.parse(text) as { allowScripts?: Record<string, boolean> },
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return {};
    },
  );
  manifest.allowScripts = { ...manifest.allowScripts, [pkg]: true };
  await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);
}

function npmTarget(pkg: string) {
  if (pkg === "@opencode/cli") return ["@opencode/cli@2"];
  if (pkg === "@earendil-works/pi-coding-agent") return ["--ignore-scripts", `${pkg}@latest`];
  return [`${pkg}@latest`];
}

export async function npmInstall(
  runCommand: (command: string, args: string[]) => Promise<unknown>,
  strategy: InstallStrategy,
  pkg: string,
): Promise<void> {
  if (strategy.installKind === "npm_prefix" && strategy.prefixDir) {
    if (nativeLaunchers.has(pkg)) await allowLauncherScript(strategy.prefixDir, pkg);
    await runCommand("npm", ["install", "--prefix", strategy.prefixDir, ...npmTarget(pkg)]);
  } else {
    const allow = nativeLaunchers.has(pkg) ? [`--allow-scripts=${pkg}`] : [];
    await runCommand("npm", ["install", "-g", ...allow, ...npmTarget(pkg)]);
  }
}

export function detectNpmStrategy(
  pkg: string | undefined,
  commandPath: string,
  resolvedPath: string,
): InstallStrategy | null {
  if (!pkg) return null;
  const npmIdx = resolvedPath.indexOf(`/node_modules/${pkg}/`);
  if (npmIdx <= 0) return null;
  const prefixDir = resolvedPath.slice(0, npmIdx);
  const isGlobal = prefixDir.endsWith("/lib");
  const allow = nativeLaunchers.has(pkg);
  const manualCommand = isGlobal
    ? `npm install -g ${allow ? `--allow-scripts=${pkg} ` : ""}${npmTarget(pkg).join(" ")}`
    : (allow ? `npm pkg set "allowScripts.${pkg}=true" --json --prefix ${prefixDir} && ` : "") +
      `npm install --prefix ${prefixDir} ${npmTarget(pkg).join(" ")}`;
  return {
    canUpdate: true,
    installKind: isGlobal ? "npm_global" : "npm_prefix",
    commandPath,
    resolvedPath,
    ...(isGlobal ? {} : { prefixDir }),
    manualCommand,
  };
}
