import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { settleAccount } from "../../src/app/account-epoch.js";
import {
  api,
  ApiError,
  cachedResponse,
  clearResponseCache,
  request,
  setCsrf,
  uploadFile,
} from "../../src/client-api.js";

beforeEach(() => {
  vi.useFakeTimers();
  setCsrf("current-session-csrf");
  clearResponseCache();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setCsrf("");
});
function stalledBody() {
  let signal: AbortSignal | undefined;
  const fetch = vi.fn(async (_path: string, init: RequestInit) => {
    signal = init.signal as AbortSignal;
    return {
      ok: true,
      status: 200,
      text: () =>
        new Promise<string>((_resolve, reject) => {
          if (signal!.aborted) reject(signal!.reason as Error);
          else
            signal!.addEventListener("abort", () => reject(signal!.reason as Error), {
              once: true,
            });
        }),
    };
  });
  vi.stubGlobal("fetch", fetch);
  return {
    fetch,
    get signal() {
      return signal;
    },
  };
}

describe("client request recovery", () => {
  it.each([
    { method: undefined, deadline: 20_000 },
    { method: "POST", deadline: 60_000 },
  ])(
    "includes response-body reading in the $method request deadline",
    async ({ method, deadline }) => {
      const transport = stalledBody();
      const pending = api("/bootstrap", method ? { method, body: "{}" } : {});
      const failure = expect(pending).rejects.toMatchObject({
        status: 504,
        code: "CONNECTION_UNAVAILABLE",
      });
      await vi.advanceTimersByTimeAsync(deadline - 1);
      expect(transport.signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await failure;
      expect(transport.signal?.aborted).toBe(true);
      expect(transport.fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { method: undefined, draft: false, deadline: 20_000 },
    { method: "POST", draft: true, deadline: 60_000 },
  ])(
    "mentions the draft only when a $method request was a write",
    async ({ method, draft, deadline }) => {
      stalledBody();
      const failure = expect(api("/today", method ? { method, body: "{}" } : {})).rejects.toSatisfy(
        (error: Error) => error.message.includes("draft") === draft,
      );
      await vi.advanceTimersByTimeAsync(deadline);
      await failure;
    },
  );

  // A read that never reached the app used to promise that a draft was kept, on screens with none.
  it.each([
    { method: undefined, draft: false },
    { method: "POST", draft: true },
  ])(
    "mentions the draft only when a $method request that never reached the app was a write",
    async ({ method, draft }) => {
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
      await expect(api("/today", method ? { method, body: "{}" } : {})).rejects.toSatisfy(
        (error: Error & { code?: string }) =>
          error.code === "CONNECTION_UNAVAILABLE" && error.message.includes("draft") === draft,
      );
    },
  );

  it("reads once more when an assistant turned private mid-read, and only once", async () => {
    const changed = {
      ok: false,
      status: 503,
      headers: new Headers(),
      text: async () => JSON.stringify({ error: "Assistants changed", code: "assistants_changed" }),
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(changed)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: async () => '{"bots":[]}',
      });
    vi.stubGlobal("fetch", fetch);
    await expect(api("/bootstrap")).resolves.toEqual({ bots: [] });
    fetch.mockReset().mockResolvedValue(changed);
    await expect(api("/bots")).rejects.toMatchObject({ status: 503, code: "assistants_changed" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("preserves caller cancellation while reading the body instead of reporting a connection failure", async () => {
    const transport = stalledBody(),
      caller = new AbortController(),
      reason = new Error("Identity changed");
    const pending = api("/bootstrap", { signal: caller.signal });
    const failure = expect(pending).rejects.toBe(reason);
    await vi.advanceTimersByTimeAsync(0);
    caller.abort(reason);
    await failure;
    expect(transport.signal?.aborted).toBe(true);
    expect(transport.fetch).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects unreadable successful responses instead of returning an empty successful bootstrap", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>Proxy error</html>", { status: 200 })),
    );
    await expect(api("/bootstrap")).rejects.toMatchObject({
      status: 502,
      code: "INVALID_RESPONSE",
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("propagates an already-aborted caller signal to fetch immediately", async () => {
    const transport = stalledBody(),
      caller = new AbortController(),
      reason = new Error("Already cancelled");
    caller.abort(reason);
    await expect(api("/bootstrap", { signal: caller.signal })).rejects.toBe(reason);
    expect(transport.signal?.aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("sets confirmRequired on ApiError only when the server returns a boolean", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Confirm first", confirmRequired: true }), {
          status: 403,
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "Denied", confirmRequired: "yes" }), {
          status: 403,
        }),
      );
    vi.stubGlobal("fetch", fetch);
    const confirmed = await api("/terminal/attach", { method: "POST", body: "{}" }).catch(
      (error: unknown) => error,
    );
    expect(confirmed).toBeInstanceOf(ApiError);
    expect(confirmed).toMatchObject({ status: 403, confirmRequired: true });
    const plain = await api("/terminal/attach", { method: "POST", body: "{}" }).catch(
      (error: unknown) => error,
    );
    expect(plain).toBeInstanceOf(ApiError);
    expect((plain as ApiError).confirmRequired).toBeUndefined();
  });
});

describe("conditional reads", () => {
  const json = (body: unknown, etag?: string) =>
    new Response(JSON.stringify(body), { status: 200, headers: etag ? { ETag: etag } : {} });
  const notModified = () => new Response(null, { status: 304 });
  function server(...replies: Response[]) {
    const fetch = vi.fn(async (_path: string, _init: RequestInit) => replies.shift()!);
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }
  const validator = (fetch: ReturnType<typeof server>, call: number) =>
    new Headers(fetch.mock.calls[call]![1]?.headers).get("If-None-Match");

  it("revalidates only the exact path it holds and answers a 304 with the same object", async () => {
    const fetch = server(
      json({ messages: ["hello"] }, 'W/"one"'),
      notModified(),
      json({ messages: [] }),
      json({ ok: true }),
    );
    const first = await api("/bots/ranch/conversation");
    await expect(api("/bots/ranch/conversation")).resolves.toBe(first);
    expect(validator(fetch, 0)).toBeNull();
    expect(validator(fetch, 1)).toBe('W/"one"');
    await api("/bots/ranch/conversation?since=1");
    expect(validator(fetch, 2)).toBeNull();
    await api("/bots/ranch/conversation", { method: "POST", body: "{}" });
    expect(validator(fetch, 3)).toBeNull();
  });

  it("keeps the cached object when a full response repeats the same text and replaces it when the text changes", async () => {
    const fetch = server(
      json({ state: "idle" }),
      json({ state: "idle" }),
      json({ state: "working" }, 'W/"two"'),
      json({ state: "working" }),
    );
    const first = await api("/bots/ranch/conversation");
    await expect(api("/bots/ranch/conversation")).resolves.toBe(first);
    const changed = await api<{ state: string }>("/bots/ranch/conversation");
    expect(changed).not.toBe(first);
    expect(changed.state).toBe("working");
    await expect(api("/bots/ranch/conversation")).resolves.toBe(changed);
    expect(validator(fetch, 1)).toBeNull();
    expect(validator(fetch, 3)).toBe('W/"two"');
  });

  it("retries a 304 it did not ask for once without a validator instead of reporting an error", async () => {
    let fetch = server(notModified(), json({ ready: true }, 'W/"three"'));
    await expect(api("/today")).resolves.toEqual({ ready: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(validator(fetch, 1)).toBeNull();
    clearResponseCache();
    fetch = server(notModified(), notModified());
    await expect(api("/today")).rejects.toMatchObject({ status: 502, code: "INVALID_RESPONSE" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("forgets every body on an identity change, including reads that were in flight", async () => {
    let finish!: (response: Response) => void;
    const fetch = vi.fn(
      async (_path: string, _init: RequestInit) =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetch);
    const pending = api("/bootstrap");
    await vi.advanceTimersByTimeAsync(0);
    clearResponseCache();
    finish(json({ user: "one" }, 'W/"one"'));
    await pending;
    const next = api("/bootstrap");
    await vi.advanceTimersByTimeAsync(0);
    finish(json({ user: "two" }));
    await next;
    expect(validator(fetch, 1)).toBeNull();
  });

  // Reads of one path finish out of order. The cache keeps the body of the latest-started read that
  // has finished, whichever order they land in, and each caller still gets its own body.
  const orders = [
    [0, 1, 2],
    [0, 2, 1],
    [1, 0, 2],
    [1, 2, 0],
    [2, 0, 1],
    [2, 1, 0],
  ];
  it.each(orders)(
    "keeps the latest-started read of a path when three overlapping reads finish in the order %i, %i, %i",
    async (...order) => {
      const finish: ((response: Response) => void)[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_path: string, _init: RequestInit) =>
            new Promise<Response>((resolve) => finish.push(resolve)),
        ),
      );
      const reads = [0, 1, 2].map(() =>
        api<{ read: number }>("/bots/ranch/conversation?turns=20").then((data) => data.read),
      );
      await vi.advanceTimersByTimeAsync(0);
      let latest = -1;
      for (const index of order) {
        finish[index]!(json({ read: index }));
        await expect(reads[index]).resolves.toBe(index);
        latest = Math.max(latest, index);
        expect(cachedResponse<{ read: number }>("/bots/ranch/conversation?turns=20")?.read).toBe(
          latest,
        );
      }
    },
  );

  // A later-started read that confirms the cached body vouches for it as of its own start, whether it
  // lands before or after an earlier-started read that brought another body.
  const confirmations = [
    { answer: "a 304", confirm: () => notModified(), order: [2, 1] },
    { answer: "a 304", confirm: () => notModified(), order: [1, 2] },
    { answer: "the same body", confirm: () => json({ day: "kept" }, 'W/"kept"'), order: [2, 1] },
    { answer: "the same body", confirm: () => json({ day: "kept" }, 'W/"kept"'), order: [1, 2] },
  ];
  it.each(confirmations)(
    "keeps the body a later-started read answered with $answer confirmed, finishing in the order $order",
    async ({ confirm, order }) => {
      const finish: ((response: Response) => void)[] = [];
      vi.stubGlobal(
        "fetch",
        vi.fn(
          (_path: string, _init: RequestInit) =>
            new Promise<Response>((resolve) => finish.push(resolve)),
        ),
      );
      const first = api("/today");
      await vi.advanceTimersByTimeAsync(0);
      finish[0]!(json({ day: "kept" }, 'W/"kept"'));
      const kept = await first;
      const reads = [first, api("/today"), api("/today")];
      await vi.advanceTimersByTimeAsync(0);
      for (const index of order) {
        finish[index]!(index === 2 ? confirm() : json({ day: "older" }, 'W/"older"'));
        await reads[index];
      }
      await expect(reads[2]).resolves.toBe(kept);
      expect(cachedResponse("/today")).toBe(kept);
    },
  );

  it("bounds the cache by count and size, evicting the least recently used path", async () => {
    const fetch = server(
      ...Array.from({ length: 64 }, (_, index) => json({ index }, `W/"${index}"`)),
      notModified(),
      json({ index: 64 }, 'W/"64"'),
      json({ index: 1 }),
      notModified(),
      json({ blob: "x".repeat(4_000_001) }, 'W/"big"'),
      json({ blob: "" }),
    );
    for (let index = 0; index < 64; index++) await api(`/item/${index}`);
    await api("/item/0");
    await api("/item/64");
    await api("/item/1");
    await api("/item/0");
    expect([validator(fetch, 64), validator(fetch, 66), validator(fetch, 67)]).toEqual([
      'W/"0"',
      null,
      'W/"0"',
    ]);
    await api("/large");
    await api("/large");
    expect(validator(fetch, 69)).toBeNull();
  });

  it("clears the response cache and CSRF token when an account ends", async () => {
    const fetch = server(
      json({ messages: ["one"] }, 'W/"member-one"'),
      json({ messages: ["two"] }),
      json({ ok: true }),
    );
    setCsrf("member-one-csrf");
    await api("/bots/ranch/conversation");
    settleAccount({ signedOut: true });
    await api("/bots/ranch/conversation");
    expect(validator(fetch, 1)).toBeNull();
    await api("/bots/ranch/conversation", { method: "POST", body: "{}" });
    expect(new Headers(fetch.mock.calls[2]![1]?.headers).get("X-CSRF-Token")).toBe("");
  });
});

describe("attachment uploads", () => {
  class FakeRequest {
    static last: FakeRequest;
    static answer: ((request: FakeRequest) => void) | undefined;
    method = "";
    upload: {
      onprogress?: (event: { loaded: number; total: number; lengthComputable: boolean }) => void;
    } = {};
    headers: Record<string, string> = {};
    status = 0;
    responseText = "";
    sent?: FormData;
    onload?: () => void;
    onerror?: () => void;
    onabort?: () => void;
    constructor() {
      FakeRequest.last = this;
    }
    open(method: string) {
      this.method = method;
    }
    setRequestHeader(name: string, value: string) {
      this.headers[name] = value;
    }
    send(body: FormData) {
      this.sent = body;
      FakeRequest.answer?.(this);
    }
    abort() {
      this.onabort?.();
    }
    respond(status: number, body: unknown) {
      this.status = status;
      this.responseText = JSON.stringify(body);
      this.onload?.();
    }
  }
  beforeEach(() => {
    FakeRequest.answer = undefined;
    vi.stubGlobal("XMLHttpRequest", FakeRequest);
  });
  const photo = () => new File(["pixels"], "photo.png", { type: "image/png" });

  it("uses the confirmed offset to skip uploaded chunks and scales progress across the file", async () => {
    const chunk = 1024 * 1024;
    const file = new File([new Uint8Array(2 * chunk), "last"], "notes.txt", { type: "text/plain" });
    const uploadId = crypto.randomUUID();
    const requests: FakeRequest[] = [],
      progress: number[] = [];
    FakeRequest.answer = (request) => {
      requests.push(request);
      request.upload.onprogress!({ loaded: 1, total: 2, lengthComputable: true });
      if (requests.length === 1) request.respond(200, { offset: 2 * chunk });
      else request.respond(200, { offset: file.size, file: { id: "done", size: file.size } });
    };
    await expect(
      uploadFile("/bots/b/uploads", file, { uploadId, onProgress: (sent) => progress.push(sent) }),
    ).resolves.toMatchObject({ id: "done" });
    expect(requests.map((r) => r.method)).toEqual(["PUT", "PUT"]);
    expect(requests.map((r) => r.headers["Upload-Offset"])).toEqual(["0", String(2 * chunk)]);
    for (const r of requests) {
      expect(r.headers["Upload-Id"]).toBe(uploadId);
      expect(r.headers["Upload-Length"]).toBe(String(file.size));
      expect(r.headers["Upload-Checksums"]!.split(",")).toHaveLength(3);
    }
    expect(await (requests[1]!.sent!.get("file") as File).text()).toBe("last");
    expect(progress).toContain((2 * chunk + 2) / file.size);
  });

  it("falls back to a whole file for an older server and refuses a stalled offset", async () => {
    const file = new File([new Uint8Array(1024 * 1024 + 1)], "notes.txt", { type: "text/plain" });
    const uploadId = crypto.randomUUID();
    FakeRequest.answer = (r) =>
      r.method === "PUT" ? r.respond(404, { error: "Not Found" }) : r.respond(200, { id: "old" });
    await expect(uploadFile("/bots/b/uploads", file, { uploadId })).resolves.toMatchObject({
      id: "old",
    });
    expect((FakeRequest.last.sent!.get("file") as File).size).toBe(file.size);
    expect(FakeRequest.last.headers["Upload-Id"]).toBe(uploadId);
    FakeRequest.answer = (r) => r.respond(200, { offset: 0 });
    await expect(uploadFile("/bots/b/uploads", file, { uploadId })).rejects.toMatchObject({
      status: 502,
    });
  });

  it("reports progress, sends the session token and returns the stored file", async () => {
    const progress: number[] = [];
    const pending = uploadFile("/bots/b/uploads", photo(), {
      onProgress: (sent) => progress.push(sent),
    });
    const request = FakeRequest.last;
    expect(request.headers["X-CSRF-Token"]).toBe("current-session-csrf");
    expect((request.sent!.get("file") as File).name).toBe("photo.png");
    request.upload.onprogress!({ loaded: 3, total: 6, lengthComputable: true });
    request.respond(200, { id: "f1", name: "photo.png", mime: "image/png" });
    await expect(pending).resolves.toMatchObject({ id: "f1" });
    expect(progress).toEqual([0.5]);
  });

  it("explains a rejected upload and gives up only after progress stalls", async () => {
    const rejected = uploadFile("/bots/b/uploads", photo());
    FakeRequest.last.respond(415, { error: "Use PNG images." });
    await expect(rejected).rejects.toMatchObject({ status: 415, message: "Use PNG images." });
    const stalled = uploadFile("/bots/b/uploads", photo());
    let settled = false;
    stalled
      .catch(() => {})
      .finally(() => {
        settled = true;
      });
    const failure = expect(stalled).rejects.toMatchObject({
      status: 504,
      message: expect.stringContaining("stopped making progress"),
    });
    await vi.advanceTimersByTimeAsync(59_000);
    FakeRequest.last.upload.onprogress!({ loaded: 1, total: 6, lengthComputable: true });
    await vi.advanceTimersByTimeAsync(59_000);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1_000);
    await failure;
  });

  it("treats cancellation as cancellation, not a connection failure", async () => {
    const controller = new AbortController();
    const pending = uploadFile("/bots/b/uploads", photo(), { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("typed route requests", () => {
  const ok = (body: unknown) => ({
    ok: true,
    status: 200,
    headers: new Headers(),
    text: async () => JSON.stringify(body),
  });
  it("fills and encodes path parameters, drops unset query values, and sends JSON writes with the CSRF token", async () => {
    const fetch = vi.fn().mockResolvedValue(ok({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    await request("GET /bots/:id/conversation", {
      params: { id: "a b/c" },
      query: { turns: 20, start: undefined } as unknown as { turns: number; start?: string },
    });
    expect(fetch.mock.calls[0]![0]).toBe("/api/bots/a%20b%2Fc/conversation?turns=20");
    expect(fetch.mock.calls[0]![1]?.method).toBeUndefined();
    await request("POST /bots/:id/requests/:approvalId", {
      params: { id: "bot", approvalId: "req/1" },
      body: { answers: { q1: "yes" } },
    });
    const [path, init] = fetch.mock.calls[1]!;
    expect(path).toBe("/api/bots/bot/requests/req%2F1");
    expect(init).toMatchObject({
      method: "POST",
      body: JSON.stringify({ answers: { q1: "yes" } }),
    });
    expect(new Headers(init.headers).get("X-CSRF-Token")).toBe("current-session-csrf");
    await request("GET /bots");
    expect(fetch.mock.calls[2]![0]).toBe("/api/bots");
  });
  it("sends a route without a body as a bare POST with the CSRF token", async () => {
    const fetch = vi.fn().mockResolvedValue(ok({ ok: true }));
    vi.stubGlobal("fetch", fetch);
    await request("POST /connection/retry");
    const [path, init] = fetch.mock.calls[0]!;
    expect(path).toBe("/api/connection/retry");
    expect(init.method).toBe("POST");
    expect(init.body).toBeUndefined();
    const headers = new Headers(init.headers);
    expect(headers.get("Content-Type")).toBeNull();
    expect(headers.get("X-CSRF-Token")).toBe("current-session-csrf");
  });
  // The server reads an application/json preferences body as a whole object and clears what it leaves out.
  it("sends a preferences save as a merge patch and other bodies as JSON", async () => {
    const fetch = vi.fn().mockResolvedValue(ok({}));
    vi.stubGlobal("fetch", fetch);
    await request("PATCH /preferences", { body: { theme: "dark" } });
    await request("PUT /preferences/models", { body: { modelFavorites: [] } });
    const sent = fetch.mock.calls.map(([, init]) => new Headers(init.headers));
    expect(sent.map((headers) => headers.get("Content-Type"))).toEqual([
      "application/merge-patch+json",
      "application/json",
    ]);
    expect(sent[0]!.get("X-CSRF-Token")).toBe("current-session-csrf");
  });
  it("shares the GET cache with api() for the same path", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        ok({ text: "saved", attachments: [], revision: 1, reason: "edit", sentRevision: 0 }),
      );
    vi.stubGlobal("fetch", fetch);
    const first = await request("GET /bots/:id/draft", { params: { id: "bot" } });
    expect(first?.revision).toBe(1);
    expect(await api("/bots/bot/draft")).toBe(first);
  });
});

// Compiled with the suite. Invalid calls must stay compile errors as routes evolve.
export function _checkFeatureRouteTypes() {
  const memory: Promise<import("../../src/shared/experience").ProfileMemory> = request(
    "GET /bots/:id/memory",
    { params: { id: "ranch" } },
  );
  void memory;
  // @ts-expect-error Search requires its query, even when an options object is supplied.
  void request("GET /search", {});
  // @ts-expect-error A routine saved item needs its native output locator.
  void request("POST /saved", { body: { kind: "routine", botId: "ranch", title: "Output" } });
}
