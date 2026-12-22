import { execFile, spawn } from "node:child_process";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, it } from "vitest";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../", import.meta.url));
const build = "scripts/build-server.mjs";
const check = "scripts/bun-service-check.mjs";
const bundle = "dist/server/index.js";
const host = "127.0.0.1";
// The one Bun pin, shared with CI and deploy.
const bunVersion = readFileSync(join(root, ".bun-version"), "utf8").trim();

it("reports how to install Bun when the build cannot find it on PATH", async () => {
  await expect(
    run(process.execPath, [build], { cwd: root, env: { PATH: "" }, timeout: 5_000 }),
  ).rejects.toMatchObject({ code: 1, stderr: expect.stringContaining("Bun is missing from PATH") });
});

it("fails loudly when Bun version mismatches .bun-version without wiping dist/server", async () => {
  const release = await mkdtemp(join(root, "node_modules", ".wildbots-bun-ver-"));
  const fakeBin = join(release, "bin");
  try {
    await mkdir(join(release, "scripts"), { recursive: true });
    await mkdir(join(release, "dist", "server"), { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await Promise.all([
      cp(join(root, build), join(release, build)),
      cp(join(root, "scripts/ascii-bundle.mjs"), join(release, "scripts/ascii-bundle.mjs")),
      cp(join(root, ".bun-version"), join(release, ".bun-version")),
    ]);
    await writeFile(join(release, "dist", "server", "keep.js"), "ok");
    const fakeBun = join(fakeBin, "bun");
    writeFileSync(fakeBun, '#!/bin/sh\necho "0.0.1"\n');
    chmodSync(fakeBun, 0o755);

    await expect(
      run(process.execPath, [build], {
        cwd: release,
        env: { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}` },
        timeout: 5_000,
      }),
    ).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining(
        `Expected Bun ${bunVersion} (from .bun-version), found 0.0.1.`,
      ),
    });
    expect(await readFile(join(release, "dist", "server", "keep.js"), "utf8")).toBe("ok");
  } finally {
    await rm(release, { recursive: true, force: true });
  }
});

it("cleans stale dist/server files before running bun build", async () => {
  const release = await mkdtemp(join(root, "node_modules", ".wildbots-bun-clean-"));
  const fakeBin = join(release, "bin");
  try {
    await mkdir(join(release, "scripts"), { recursive: true });
    await mkdir(join(release, "dist", "server"), { recursive: true });
    await mkdir(fakeBin, { recursive: true });
    await Promise.all([
      cp(join(root, build), join(release, build)),
      cp(join(root, "scripts/ascii-bundle.mjs"), join(release, "scripts/ascii-bundle.mjs")),
      cp(join(root, ".bun-version"), join(release, ".bun-version")),
    ]);
    await writeFile(join(release, "dist", "server", "stale.js"), "old");
    await writeFile(join(release, "dist", "server", "stale.js.map"), "{}");
    const fakeBun = join(fakeBin, "bun");
    writeFileSync(
      fakeBun,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "${bunVersion}"
  exit 0
fi
mkdir -p dist/server
printf 'export const ok = 1;\\n' > dist/server/index.js
`,
    );
    chmodSync(fakeBun, 0o755);

    await run(process.execPath, [build], {
      cwd: release,
      env: { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}` },
      timeout: 5_000,
    });
    await expect(
      readFile(join(release, "dist", "server", "stale.js"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      readFile(join(release, "dist", "server", "stale.js.map"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(release, "dist", "server", "index.js"), "utf8")).toContain(
      "export const ok = 1;",
    );
  } finally {
    await rm(release, { recursive: true, force: true });
  }
});

it("checks terminal-host.js.map and client artifacts unless --server-only is passed", async () => {
  const release = await mkdtemp(join(root, "node_modules", ".wildbots-bun-check-"));
  try {
    await mkdir(join(release, "scripts"), { recursive: true });
    await mkdir(join(release, "dist", "server"), { recursive: true });
    await Promise.all([
      cp(join(root, check), join(release, check)),
      cp(join(root, ".bun-version"), join(release, ".bun-version")),
    ]);
    const fakeBun = join(release, "fake-bun");
    writeFileSync(fakeBun, `#!/bin/sh\necho "${bunVersion}"\n`);
    chmodSync(fakeBun, 0o755);
    const preflight = (...args: string[]) =>
      run(process.execPath, [check, ...args], { cwd: release, timeout: 5_000 });

    await expect(preflight("--bad-flag", fakeBun)).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("Usage: bun-service-check.mjs [--server-only]"),
    });
    await expect(preflight("relative-bun")).rejects.toMatchObject({
      code: 2,
      stderr: expect.stringContaining("provide the absolute path to Bun"),
    });

    await writeFile(join(release, "dist", "server", "index.js"), "a");
    await writeFile(join(release, "dist", "server", "index.js.map"), "{}");
    await writeFile(join(release, "dist", "server", "terminal-host.js"), "b");
    await expect(preflight("--server-only", fakeBun)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("terminal-host.js.map"),
    });

    await writeFile(join(release, "dist", "server", "terminal-host.js.map"), "{}");
    expect((await preflight("--server-only", fakeBun)).stdout).toContain(
      `Bun ${bunVersion} and the WildBots server bundle are ready.`,
    );

    await expect(preflight(fakeBun)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("Run pnpm run build:client."),
    });

    await mkdir(join(release, "dist", "client"), { recursive: true });
    await writeFile(join(release, "dist", "client", "index.html"), "<!doctype html>");
    await expect(preflight(fakeBun)).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining("sw.js"),
    });

    await writeFile(join(release, "dist", "client", "sw.js"), "// sw");
    expect((await preflight(fakeBun)).stdout).toContain(
      `Bun ${bunVersion} and the WildBots server and client bundles are ready.`,
    );
  } finally {
    await rm(release, { recursive: true, force: true });
  }
});

it(
  "builds and starts the systemd server bundle under the pinned Bun",
  { timeout: 25_000 },
  async ({ skip }) => {
    const { stdout } = await run("bun", ["--no-env-file", "-p", "process.execPath"], {
      cwd: root,
      timeout: 5_000,
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") skip("Bun is absent from PATH");
      throw error;
    });
    const bun = stdout.trim();
    // Each run gets its own dist and database. Bun resolves dependencies from the worktree's pnpm install.
    const release = await mkdtemp(join(root, "node_modules", ".wildbots-bun-"));
    try {
      await mkdir(join(release, "scripts"));
      await Promise.all([
        cp(join(root, build), join(release, build)),
        cp(join(root, "scripts/ascii-bundle.mjs"), join(release, "scripts/ascii-bundle.mjs")),
        cp(join(root, check), join(release, check)),
        cp(join(root, "src"), join(release, "src"), { recursive: true }),
        cp(join(root, ".bun-version"), join(release, ".bun-version")),
        cp(join(root, "package.json"), join(release, "package.json")),
        cp(join(root, "tsconfig.json"), join(release, "tsconfig.json")),
      ]);
      const preflight = (binary: string) =>
        run(process.execPath, [check, binary], { cwd: release, timeout: 7_000 });

      await expect(preflight("bun")).rejects.toMatchObject({
        stderr: expect.stringContaining("provide the absolute path to Bun"),
      });
      await expect(preflight(join(release, "missing-bun"))).rejects.toMatchObject({
        stderr: expect.stringContaining("Cannot run Bun at "),
      });
      await expect(preflight(process.execPath)).rejects.toMatchObject({
        stderr: expect.stringContaining(`Expected Bun ${bunVersion}`),
      });
      await expect(preflight(bun)).rejects.toMatchObject({
        stderr: expect.stringContaining("Run pnpm run build:server:bun."),
      });

      await run(process.execPath, [build], { cwd: release, timeout: 10_000 });
      expect(
        (
          await run(process.execPath, [check, "--server-only", bun], {
            cwd: release,
            timeout: 7_000,
          })
        ).stdout,
      ).toContain(`Bun ${bunVersion}`);
      await expect(preflight(bun)).rejects.toMatchObject({
        stderr: expect.stringContaining("Run pnpm run build:client."),
      });
      await mkdir(join(release, "dist", "client"), { recursive: true });
      await writeFile(join(release, "dist", "client", "index.html"), "<!doctype html>");
      await writeFile(join(release, "dist", "client", "sw.js"), "// sw");
      expect((await preflight(bun)).stdout).toContain(`Bun ${bunVersion}`);
      expect(await readFile(join(release, bundle), "utf8")).toMatch(
        /\/\/# sourceMappingURL=index\.js\.map/,
      );
      expect(await readFile(join(release, "dist/server/terminal-host.js"), "utf8")).toContain(
        "The system terminal could not be attached.",
      );
      // JavaScriptCore holds an all-ASCII source as Latin-1, half the memory of the UTF-16 one
      // character more would cost. The minified bundles must stay that way, maps beside them.
      for (const name of ["index.js", "terminal-host.js"]) {
        const bytes = await readFile(join(release, "dist/server", name));
        expect(
          bytes.findIndex((byte) => byte > 0x7f),
          `${name} has a non-ASCII byte`,
        ).toBe(-1);
        expect(
          JSON.parse(await readFile(join(release, "dist/server", `${name}.map`), "utf8")),
        ).toMatchObject({ version: 3 });
      }

      const listener = createServer().listen(0, host);
      await once(listener, "listening");
      const { port } = listener.address() as AddressInfo;
      listener.close();
      await once(listener, "close");

      // This value would stop the server at startup if Bun loaded the release's .env.local.
      await writeFile(join(release, ".env.local"), "LOG_LEVEL=invalid\n");
      const child = spawn(bun, ["run", "--no-env-file", "--no-install", bundle], {
        cwd: release,
        env: {
          PATH: process.env.PATH,
          HOST: host,
          PORT: String(port),
          APP_ORIGIN: `http://${host}:${port}`,
          APP_DATABASE: join(release, "app.sqlite"),
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk: Buffer) => (output += chunk));
      child.stderr.on("data", (chunk: Buffer) => (output += chunk));
      const closed = new Promise((resolve) => {
        child.once("error", (error) => (output += error.message));
        child.once("close", (code, signal) => resolve([code, signal]));
      });
      const watchdog = setTimeout(() => child.kill("SIGKILL"), 10_000);
      try {
        await expect
          .poll(
            async () => {
              const response = await fetch(`http://${host}:${port}/api/health`, {
                signal: AbortSignal.timeout(1_000),
              });
              return response.json();
            },
            { timeout: 5_000 },
          )
          .toEqual({ ok: true });
        child.kill("SIGTERM");
        expect(await closed, output).toEqual([0, null]);
      } catch (error) {
        throw new Error(`Bundled server failed.\n${output}`, { cause: error });
      } finally {
        clearTimeout(watchdog);
        if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        await closed;
      }
    } finally {
      await rm(release, { recursive: true, force: true });
    }
  },
);
