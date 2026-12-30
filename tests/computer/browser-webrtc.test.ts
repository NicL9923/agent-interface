// @vitest-environment node
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { afterEach, expect, it } from "vitest";
import {
  browserEgressChromeArgs,
  startBrowserEgressProxy,
} from "../../src/server/harness/browser-egress-proxy.js";
import { chromeStarts, reportFromChrome } from "../helpers/real-chrome.js";

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// Chrome ignores a flag it does not know, so only a real browser shows that these ones work.
it.skipIf(!chromeStarts)(
  "keeps a page's WebRTC traffic from going around the proxy",
  { timeout: 40_000 },
  async () => {
    let packets = 0;
    const stun = createSocket("udp4").on("message", () => packets++);
    stun.bind(0, "127.0.0.1");
    await once(stun, "listening");
    cleanups.push(() => stun.close());
    const proxy = await startBrowserEgressProxy({
      allowPrivateHosts: true,
      allowedPrivateHosts: [],
    });
    cleanups.push(() => proxy.close());

    // The first event decides it: a candidate, or none because gathering ended.
    const candidate = await reportFromChrome(
      () => `<script>(async () => {
        const peer = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${stun.address().port}" }] });
        peer.createDataChannel("x");
        peer.onicecandidate = (event) => report(event.candidate?.candidate ?? "none");
        await peer.setLocalDescription(await peer.createOffer());
      })()</script>`,
      { args: browserEgressChromeArgs(proxy.port) },
    );
    expect(candidate).toBe("none");
    expect(packets).toBe(0);
  },
);
