import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { childEnv } from "../../src/server/child-env.js";
import { spawn } from "../../src/server/child-process.js";
import { findChromeBinary, probeChromeSandbox } from "../../src/server/harness/chrome-sandbox.js";

const chrome = findChromeBinary();
/** False where no installed browser can start sandboxed, so its tests skip. */
export const chromeStarts = !!chrome && (await probeChromeSandbox(chrome)).state === "works";

/** Opens a page in the installed browser and answers with the first text it passes to `report()`. */
export async function reportFromChrome(
  page: (origin: string) => string,
  { args = [] }: { args?: readonly string[] } = {},
): Promise<string> {
  const reported = Promise.withResolvers<string>();
  const site = createServer((req, res) => {
    if (req.url?.startsWith("/report?")) {
      reported.resolve(decodeURIComponent(req.url.slice("/report?".length)));
      return void res.end();
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(
      `<script>const report = (text) => fetch("/report?" + encodeURIComponent(text));</script>${page(`http://${req.headers.host}`)}`,
    );
  });
  site.listen(0, "127.0.0.1");
  await once(site, "listening");
  const profile = mkdtempSync(join(tmpdir(), "wildbots-real-chrome-"));
  const browser = spawn(
    chrome!,
    [
      "--headless=new",
      "--disable-gpu",
      "--no-first-run",
      `--user-data-dir=${profile}`,
      ...args,
      `http://127.0.0.1:${(site.address() as AddressInfo).port}/`,
    ],
    {
      stdio: "ignore",
      env: childEnv({
        inherit: "nothing",
        values: { PATH: "/usr/bin:/bin", HOME: profile, XDG_CONFIG_HOME: profile, TMPDIR: profile },
      }),
    },
  );
  const exited = once(browser, "exit");
  try {
    return await Promise.race([
      reported.promise,
      exited.then(() => Promise.reject(new Error("The browser closed before the page reported."))),
    ]);
  } finally {
    browser.kill("SIGKILL");
    await exited;
    site.closeAllConnections();
    site.close();
    rmSync(profile, { recursive: true, force: true, maxRetries: 5 });
  }
}
