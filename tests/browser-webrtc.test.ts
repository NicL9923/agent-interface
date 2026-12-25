// @vitest-environment node
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { childEnv } from "../src/server/child-env.js";
import { spawn } from "../src/server/child-process.js";
import {
  browserEgressChromeArgs,
  startBrowserEgressProxy,
} from "../src/server/harness/browser-egress-proxy.js";
import { findChromeBinary, probeChromeSandbox } from "../src/server/harness/chrome-sandbox.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const chrome = findChromeBinary();
const starts = !!chrome && (await probeChromeSandbox(chrome)).state === "works";

// Chrome ignores a flag it does not know, so only a real browser shows that these ones work.
it.skipIf(!starts)(
  "keeps a page's WebRTC traffic from going around the proxy",
  { timeout: 40_000 },
  async () => {
    let packets = 0;
    const stun = createSocket("udp4").on("message", () => packets++);
    stun.bind(0, "127.0.0.1");
    await once(stun, "listening");
    cleanups.push(() => stun.close());

    const candidates: string[] = [];
    const gathered = Promise.withResolvers<void>();
    const site = createServer((req, res) => {
      if (req.url?.startsWith("/candidate?")) {
        const candidate = decodeURIComponent(req.url.slice("/candidate?".length));
        if (candidate) candidates.push(candidate);
        // The first answer decides it: a candidate, or none because gathering ended.
        gathered.resolve();
        return void res.end();
      }
      res.setHeader("content-type", "text/html");
      res.end(`<script>(async () => {
        const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${stun.address().port}" }] });
        peer.createDataChannel("x");
        peer.onicecandidate = (event) => fetch("/candidate?" + encodeURIComponent(event.candidate?.candidate ?? ""));
        await peer.setLocalDescription(await peer.createOffer());
      })()</script>`);
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    cleanups.push(() => {
      site.closeAllConnections();
      site.close();
    });
    const proxy = await startBrowserEgressProxy({
      allowPrivateHosts: true,
      allowedPrivateHosts: [],
    });
    cleanups.push(() => proxy.close());

    const profile = mkdtempSync(join(tmpdir(), "wildbots-webrtc-"));
    cleanups.push(() => rmSync(profile, { recursive: true, force: true, maxRetries: 5 }));
    const browser = spawn(
      chrome!,
      [
        "--headless=new",
        "--disable-gpu",
        "--no-first-run",
        `--user-data-dir=${profile}`,
        ...browserEgressChromeArgs(proxy.port),
        `http://127.0.0.1:${(site.address() as AddressInfo).port}/`,
      ],
      {
        stdio: "ignore",
        env: childEnv({
          inherit: "nothing",
          values: {
            PATH: "/usr/bin:/bin",
            HOME: profile,
            XDG_CONFIG_HOME: profile,
            TMPDIR: profile,
          },
        }),
      },
    );
    cleanups.push(async () => {
      browser.kill("SIGKILL");
      if (browser.exitCode === null && browser.signalCode === null) await once(browser, "exit");
    });

    await gathered.promise;
    expect(candidates).toEqual([]);
    expect(packets).toBe(0);
  },
);
