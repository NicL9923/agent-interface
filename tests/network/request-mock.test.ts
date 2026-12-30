// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import * as realClientApi from "../../src/client-api";
import {
  resetStrictClientApi,
  strictClientApi,
  takeHeartbeats,
  takeUnconfiguredClientApiCalls,
  unconfiguredClientApi,
} from "../helpers/request-mock";

describe("strictClientApi", () => {
  it("rejects with descriptive errors naming method and path for unconfigured calls", async () => {
    const mocked = strictClientApi(realClientApi);

    await expect(mocked.api("/bootstrap?roster=lean")).rejects.toThrow(
      "Unconfigured client-api GET /bootstrap?roster=lean",
    );
    await expect(mocked.api("/sessions/old", { method: "delete" })).rejects.toThrow(
      "Unconfigured client-api DELETE /sessions/old",
    );
    await expect(mocked.write("/bots/shared/messages", { text: "hi" })).rejects.toThrow(
      "Unconfigured client-api POST /bots/shared/messages",
    );
    await expect(mocked.write("/bots/shared/draft", { text: "hi" }, "PUT")).rejects.toThrow(
      "Unconfigured client-api PUT /bots/shared/draft",
    );
    await expect(mocked.write("/saved/item-1", {}, "DELETE")).rejects.toThrow(
      "Unconfigured client-api DELETE /saved/item-1",
    );
    await expect(mocked.uploadFile("/bots/shared/uploads")).rejects.toThrow(
      "Unconfigured client-api POST /bots/shared/uploads",
    );

    await expect(mocked.request("GET /bootstrap", { query: { roster: "lean" } })).rejects.toThrow(
      "Unconfigured client-api GET /bootstrap?roster=lean",
    );
    await expect(
      mocked.request("POST /bots/:id/stop", { params: { id: "shared" }, body: {} }),
    ).rejects.toThrow("Unconfigured client-api POST /bots/shared/stop");
    await expect(
      mocked.request("PUT /bots/:id/draft", {
        params: { id: "shared" },
        body: { text: "hello", attachments: [] },
      }),
    ).rejects.toThrow("Unconfigured client-api PUT /bots/shared/draft");
    await expect(
      mocked.request("DELETE /saved/:id", { params: { id: "saved-1" } }),
    ).rejects.toThrow("Unconfigured client-api DELETE /saved/saved-1");
    expect(takeUnconfiguredClientApiCalls()).toEqual([
      "GET /bootstrap?roster=lean",
      "DELETE /sessions/old",
      "POST /bots/shared/messages",
      "PUT /bots/shared/draft",
      "DELETE /saved/item-1",
      "POST /bots/shared/uploads",
      "GET /bootstrap?roster=lean",
      "POST /bots/shared/stop",
      "PUT /bots/shared/draft",
      "DELETE /saved/saved-1",
    ]);
  });

  it("serves configured handlers and restores strict defaults on reset", async () => {
    const mocked = strictClientApi(realClientApi);
    mocked.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === "/saved") return [{ id: "saved-1" }];
      return unconfiguredClientApi(init?.method ?? "GET", path);
    });
    mocked.write.mockImplementation(async (path: string, body?: unknown, method = "POST") => {
      if (path === "/saved/saved-1" && method === "DELETE") return { ok: true };
      if (path === "/saved" && method === "POST") return body;
      return unconfiguredClientApi(method, path);
    });
    mocked.uploadFile.mockImplementation(async (path: string) => {
      if (path === "/bots/shared/uploads") return { id: "file-1" };
      return unconfiguredClientApi("POST", path);
    });

    await expect(mocked.request("GET /saved")).resolves.toEqual([{ id: "saved-1" }]);
    await expect(
      mocked.request("POST /saved", {
        body: { botId: "shared", kind: "session", sessionId: "s1", messageId: "m1", title: "Hi" },
      }),
    ).resolves.toEqual({
      botId: "shared",
      kind: "session",
      sessionId: "s1",
      messageId: "m1",
      title: "Hi",
    });
    await expect(
      mocked.request("DELETE /saved/:id", { params: { id: "saved-1" } }),
    ).resolves.toEqual({ ok: true });
    await expect(mocked.uploadFile("/bots/shared/uploads")).resolves.toEqual({ id: "file-1" });
    await expect(mocked.request("GET /bootstrap")).rejects.toThrow(
      "Unconfigured client-api GET /bootstrap",
    );

    resetStrictClientApi(mocked);
    expect(mocked.api).not.toHaveBeenCalled();
    expect(mocked.write).not.toHaveBeenCalled();
    expect(mocked.uploadFile).not.toHaveBeenCalled();
    await expect(mocked.request("GET /saved")).rejects.toThrow(
      "Unconfigured client-api GET /saved",
    );
    await expect(
      mocked.request("DELETE /saved/:id", { params: { id: "saved-1" } }),
    ).rejects.toThrow("Unconfigured client-api DELETE /saved/saved-1");
    await expect(mocked.uploadFile("/bots/shared/uploads")).rejects.toThrow(
      "Unconfigured client-api POST /bots/shared/uploads",
    );
    expect(takeUnconfiguredClientApiCalls()).toEqual([
      "GET /bootstrap",
      "GET /saved",
      "DELETE /saved/saved-1",
      "POST /bots/shared/uploads",
    ]);
  });

  it("captures heartbeats when heartbeats: false without calling write or throwing", async () => {
    const mocked = strictClientApi(realClientApi, { heartbeats: false });

    await expect(
      mocked.request("PUT /bots/:id/presence", {
        params: { id: "shared" },
        body: { active: true },
      }),
    ).resolves.toEqual({});
    await expect(
      mocked.request("PUT /devices/activity", {
        body: { active: true },
        keepalive: true,
      }),
    ).resolves.toEqual({});

    expect(mocked.write).not.toHaveBeenCalled();
    expect(takeHeartbeats()).toEqual([
      { url: "/bots/shared/presence", body: { active: true } },
      { url: "/devices/activity", body: { active: true } },
    ]);
    expect(takeHeartbeats()).toEqual([]);

    // Non-heartbeat routes still fail loudly.
    await expect(
      mocked.request("PUT /bots/:id/draft", {
        params: { id: "shared" },
        body: { text: "x", attachments: [] },
      }),
    ).rejects.toThrow("Unconfigured client-api PUT /bots/shared/draft");
    expect(takeUnconfiguredClientApiCalls()).toEqual(["PUT /bots/shared/draft"]);
  });

  describe("heartbeat log isolation between tests", () => {
    it("leaves an untaken heartbeat behind in one test", async () => {
      const mocked = strictClientApi(realClientApi, { heartbeats: false });
      await expect(
        mocked.request("PUT /bots/:id/presence", {
          params: { id: "shared" },
          body: { active: true },
        }),
      ).resolves.toEqual({});
    });

    it("sees an empty heartbeat log in the next test after setup-ui afterEach", () => {
      expect(takeHeartbeats()).toEqual([]);
    });
  });
});
