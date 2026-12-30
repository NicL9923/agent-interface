import { botFixture, conversationFixture } from "../helpers/runtime-fixtures.js";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import multipart from "@fastify/multipart";
import { afterEach, expect, it, vi } from "vitest";
import { installAuth } from "../../src/server/auth.js";
import { createDirectVoiceService, createGrokVoiceService } from "../../src/server/direct-voice.js";
import { Store } from "../../src/server/store.js";
import { loadConfig } from "../../src/server/config.js";
import { registerVoiceRoutes, type VoiceAudio } from "../../src/server/voice.js";
import { formatBytes } from "../../src/shared/uploads.js";
import { MAX_VOICE_BYTES } from "../../src/shared/voice.js";
import { redactAgents, Roster } from "../../src/server/bot-access.js";
import type { Conversation } from "../../src/shared/types.js";
import { fakeRuntime, signIn } from "../helpers/server.js";
import { errorHandler } from "../../src/server/http-error.js";

const origin = "https://voice.example.invalid";
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});
async function setup() {
  let clock = Date.now();
  const app = Fastify({ logger: false });
  apps.push(app);
  const store = new Store(":memory:");
  const config = loadConfig({
    NODE_ENV: "production",
    APP_ORIGIN: origin,
    APP_DATABASE: ":memory:",
    GOOGLE_CLIENT_ID: "fixture",
    HOUSEHOLD_EMAILS: "first@example.invalid,second@example.invalid",
  });
  await app.register(cookie);
  await app.register(multipart);
  await installAuth(app, store, config);
  app.setErrorHandler(errorHandler({ production: true }));
  const transcribeVoice = vi.fn(async () => ({ text: " Pick up milk ", provider: "fixture" }));
  const synthesizeVoice = vi.fn<(botId: string, text: string) => Promise<VoiceAudio>>(async () => ({
    data: Buffer.from("fixture audio"),
    mime: "audio/mpeg",
  }));
  const conversation = vi.fn<() => Promise<Conversation>>(async () =>
    conversationFixture({
      botId: "ranch",
      messages: [
        { id: "reply", role: "assistant", text: "The list is ready." },
        { id: "user", role: "user", text: "secret user text" },
        { id: "ranch-inflight", role: "assistant", text: "Unfinished thought" },
      ],
    }),
  );
  const listBots = vi.fn(async () => [botFixture({ id: "ranch" })]);
  const runtime = fakeRuntime({ transcribeVoice, synthesizeVoice, conversation, listBots });
  const hidden = new Set<string>();
  const roster = new Roster(runtime, store);
  await registerVoiceRoutes(app, runtime, {
    now: () => clock,
    visible: (botId) => !hidden.has(botId),
    redact: async (message, userId) => (await redactAgents(store, roster, userId)).message(message),
  });
  app.addHook("onClose", async () => store.close());
  return {
    app,
    store,
    runtime,
    hidden,
    transcribeVoice,
    synthesizeVoice,
    conversation,
    listBots,
    first: signIn(store, origin, "first", { now: clock }),
    second: signIn(store, origin, "second", { now: clock }),
    advance: (ms: number) => {
      clock += ms;
    },
  };
}
function recording(mime = "audio/webm", data = Buffer.from("fixture recording")) {
  const boundary = "voice-fixture";
  return {
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    payload: Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="audio"; filename="../../ignored-name.webm"\r\nContent-Type: ${mime}\r\n\r\n`,
      ),
      data,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
  };
}
it("transcribes an uploaded recording and keeps the response out of caches", async () => {
  const s = await setup(),
    upload = recording();
  const response = await s.app.inject({
    method: "POST",
    url: "/api/bots/ranch/voice/transcribe",
    payload: upload.payload,
    headers: { ...upload.headers, ...s.first },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ text: "Pick up milk", provider: "fixture" });
  expect(s.transcribeVoice).toHaveBeenCalledWith("ranch", {
    mime: "audio/webm",
    data: Buffer.from("fixture recording"),
  });
  expect(response.headers["cache-control"]).toBe("private, no-store");
});
it("rejects missing assistants, unsupported, empty, oversized and malformed recordings", async () => {
  const s = await setup();
  for (const [mime, bytes, expected] of [
    ["text/html", Buffer.from("html"), 415],
    ["audio/mp4", Buffer.alloc(0), 400],
    ["audio/mp4", Buffer.alloc(MAX_VOICE_BYTES + 1), 413],
  ] as const) {
    const upload = recording(mime, bytes);
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: "/api/bots/ranch/voice/transcribe",
          headers: { ...upload.headers, ...s.first },
          payload: upload.payload,
        })
      ).statusCode,
    ).toBe(expected);
  }
  const upload = recording();
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/missing/voice/transcribe",
        headers: { ...upload.headers, ...s.first },
        payload: upload.payload,
      })
    ).statusCode,
  ).toBe(404);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/ranch/voice/transcribe",
        headers: s.first,
        payload: {},
      })
    ).statusCode,
  ).toBe(406);
  const extra = Buffer.concat([
    upload.payload.subarray(0, upload.payload.length - Buffer.byteLength("--voice-fixture--\r\n")),
    Buffer.from(
      '--voice-fixture\r\nContent-Disposition: form-data; name="extra"\r\n\r\nextra field\r\n--voice-fixture--\r\n',
    ),
  ]);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/ranch/voice/transcribe",
        headers: { ...upload.headers, ...s.first },
        payload: extra,
      })
    ).statusCode,
  ).toBe(413);
  expect(s.transcribeVoice).not.toHaveBeenCalled();
});
it("does not read a progress line aloud, because it is not a reply", async () => {
  const s = await setup();
  s.conversation.mockImplementation(async () =>
    conversationFixture({
      botId: "ranch",
      messages: [
        { id: "note", role: "assistant", text: "I'll check the list.", interim: true },
        { id: "reply", role: "assistant", text: "The list is ready." },
      ],
    }),
  );
  const speak = (messageId: string) =>
    s.app.inject({
      method: "POST",
      url: "/api/bots/ranch/voice/speak",
      headers: s.first,
      payload: { messageId },
    });
  const refused = await speak("note");
  expect(refused.statusCode).toBe(404);
  expect(refused.json().error).toBe("Choose a completed assistant reply to listen to.");
  expect(s.synthesizeVoice).not.toHaveBeenCalled();
  expect((await speak("reply")).statusCode).toBe(200);
});
it("reads only stored assistant replies and delivers speech once to its requesting identity", async () => {
  const s = await setup();
  for (const payload of [
    { messageId: "user" },
    { messageId: "missing" },
    { messageId: "reply", text: "client-controlled" },
  ])
    expect(
      (
        await s.app.inject({
          method: "POST",
          url: "/api/bots/ranch/voice/speak",
          headers: s.first,
          payload,
        })
      ).statusCode,
    ).toBe(payload.messageId === "reply" ? 400 : 404);
  expect(s.synthesizeVoice).not.toHaveBeenCalled();
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/ranch/voice/speak",
        headers: s.first,
        payload: { messageId: "ranch-inflight" },
      })
    ).statusCode,
  ).toBe(409);
  const response = await s.app.inject({
    method: "POST",
    url: "/api/bots/ranch/voice/speak",
    headers: s.first,
    payload: { messageId: "reply" },
  });
  const url = response.json().url;
  expect(response.statusCode).toBe(200);
  expect(s.synthesizeVoice).toHaveBeenCalledWith("ranch", "The list is ready.");
  expect((await s.app.inject({ url })).statusCode).toBe(401);
  expect((await s.app.inject({ url, headers: s.second })).statusCode).toBe(404);
  const audio = await s.app.inject({ url, headers: s.first });
  expect(audio.body).toBe("fixture audio");
  expect(audio.headers["content-type"]).toBe("audio/mpeg");
  expect(audio.headers["cache-control"]).toBe("private, no-store");
  expect((await s.app.inject({ url, headers: s.first })).statusCode).toBe(404);
  const concurrentUrl = (
    await s.app.inject({
      method: "POST",
      url: "/api/bots/ranch/voice/speak",
      headers: s.first,
      payload: { messageId: "reply" },
    })
  ).json().url;
  const concurrent = await Promise.all([
    s.app.inject({ url: concurrentUrl, headers: s.first }),
    s.app.inject({ url: concurrentUrl, headers: s.first }),
  ]);
  expect(concurrent.map((response) => response.statusCode).sort((a, b) => a - b)).toEqual([
    200, 404,
  ]);
});
it("expires prepared audio, replaces old audio and rejects invalid provider output", async () => {
  const s = await setup(),
    speak = () =>
      s.app.inject({
        method: "POST",
        url: "/api/bots/ranch/voice/speak",
        headers: s.first,
        payload: { messageId: "reply" },
      });
  const previous = (await speak()).json().url,
    next = (await speak()).json().url;
  expect((await s.app.inject({ url: previous, headers: s.first })).statusCode).toBe(404);
  s.advance(300001);
  expect((await s.app.inject({ url: next, headers: s.first })).statusCode).toBe(404);
  s.synthesizeVoice.mockResolvedValueOnce({ data: Buffer.from("html"), mime: "text/html" });
  expect((await speak()).statusCode).toBe(502);
});
it("limits concurrent voice provider calls for an identity and releases the slot after failure", async () => {
  const s = await setup();
  let reject!: (error: Error) => void;
  s.synthesizeVoice.mockImplementationOnce(
    () =>
      new Promise((_resolve, rejectPromise) => {
        reject = rejectPromise;
      }),
  );
  const first = s.app.inject({
    method: "POST",
    url: "/api/bots/ranch/voice/speak",
    headers: s.first,
    payload: { messageId: "reply" },
  });
  await vi.waitFor(() => expect(s.synthesizeVoice).toHaveBeenCalledOnce());
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/ranch/voice/speak",
        headers: s.first,
        payload: { messageId: "reply" },
      })
    ).statusCode,
  ).toBe(429);
  reject(new Error("provider fixture failure"));
  expect((await first).statusCode).toBe(502);
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/ranch/voice/speak",
        headers: s.first,
        payload: { messageId: "reply" },
      })
    ).statusCode,
  ).toBe(200);
});

it("refuses cached speech once its assistant becomes another member's private one", async () => {
  const s = await setup();
  const url = (
    await s.app.inject({
      method: "POST",
      url: "/api/bots/ranch/voice/speak",
      headers: s.first,
      payload: { messageId: "reply" },
    })
  ).json().url;
  s.hidden.add("ranch");
  const audio = await s.app.inject({ url, headers: s.first });
  expect([audio.statusCode, audio.body]).not.toContain("fixture audio");
  expect(audio.statusCode).toBe(404);
});

it("refuses internal replies instead of sending their text to speech", async () => {
  const s = await setup();
  s.conversation.mockResolvedValue(
    conversationFixture({
      messages: [
        {
          id: "internal",
          role: "assistant",
          text: "Internal bot reply",
          origin: { kind: "agent", visibility: "activity" },
        },
      ],
    }),
  );
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/ranch/voice/speak",
        headers: s.first,
        payload: { messageId: "internal" },
      })
    ).statusCode,
  ).toBe(404);
  expect(s.synthesizeVoice).not.toHaveBeenCalled();
});

it("rechecks message visibility before returning cached speech", async () => {
  const s = await setup();
  const response = await s.app.inject({
    method: "POST",
    url: "/api/bots/ranch/voice/speak",
    headers: s.first,
    payload: { messageId: "reply" },
  });
  expect(response.statusCode).toBe(200);
  s.conversation.mockResolvedValue(
    conversationFixture({
      messages: [
        {
          id: "reply",
          role: "assistant",
          text: "Private bot output",
          origin: { kind: "agent", visibility: "activity" },
        },
      ],
    }),
  );
  expect(
    (await s.app.inject({ url: response.json().url, headers: { cookie: s.first.cookie } }))
      .statusCode,
  ).toBe(404);
});

it("redacts a private bot source before sending a shared-chat reply to speech", async () => {
  const s = await setup();
  s.store.presentations.savePresentation("private", { shared: false, ownerId: "second" });
  s.conversation.mockResolvedValue(
    conversationFixture({
      messages: [
        {
          id: "private-reply",
          role: "assistant",
          text: "Private canary",
          origin: { kind: "agent", visibility: "conversation", handle: "private" },
        },
      ],
    }),
  );
  expect(
    (
      await s.app.inject({
        method: "POST",
        url: "/api/bots/ranch/voice/speak",
        headers: s.first,
        payload: { messageId: "private-reply" },
      })
    ).statusCode,
  ).toBe(404);
  expect(s.synthesizeVoice).not.toHaveBeenCalled();
});

it("speaks any completed reply in the conversation, not only the latest", async () => {
  const s = await setup();
  s.conversation.mockResolvedValue(
    conversationFixture({
      botId: "ranch",
      messages: [
        { id: "first", role: "assistant", text: "The first answer." },
        { id: "q", role: "user", text: "And then?" },
        { id: "latest", role: "assistant", text: "The latest answer." },
      ],
    }),
  );
  const response = await s.app.inject({
    method: "POST",
    url: "/api/bots/ranch/voice/speak",
    headers: s.first,
    payload: { messageId: "first" },
  });
  expect(response.statusCode).toBe(200);
  expect(s.synthesizeVoice).toHaveBeenCalledExactlyOnceWith("ranch", "The first answer.");
});

it.each(["ara", "eve"] as const)(
  "reads aloud with the OpenAI fallback voice when a bot's saved voice is Grok voice %s",
  async (grokVoice) => {
    const s = await setup();
    const sentVoices: unknown[] = [];
    const directVoice = createDirectVoiceService({
      apiKey: "sk-test-voice",
      fetch: async (input, init) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url !== "https://api.openai.com/v1/audio/speech")
          throw new Error(`Unexpected fetch URL: ${url}`);
        sentVoices.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}").voice);
        return new Response(Buffer.from("fallback-mp3"), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        });
      },
    });
    s.synthesizeVoice.mockImplementation((botId, text) =>
      directVoice.synthesizeVoice(botId, text, s.store.presentations.voice(botId)),
    );
    s.store.presentations.saveVoice("ranch", grokVoice);

    const response = await s.app.inject({
      method: "POST",
      url: "/api/bots/ranch/voice/speak",
      headers: s.first,
      payload: { messageId: "reply" },
    });
    expect(response.statusCode).toBe(200);
    expect(sentVoices).toEqual(["marin"]);
    const audio = await s.app.inject({ url: response.json().url, headers: s.first });
    expect(audio.statusCode).toBe(200);
    expect(audio.body).toBe("fallback-mp3");
  },
);

it("returns 400 when read aloud receives an unknown saved voice", async () => {
  const s = await setup();
  const unexpectedFetch = vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    throw new Error(`Unexpected fetch URL: ${url}`);
  });
  const directVoice = createDirectVoiceService({
    apiKey: "sk-test-voice",
    fetch: unexpectedFetch,
  });
  s.synthesizeVoice.mockImplementation((botId, text) =>
    directVoice.synthesizeVoice(botId, text, "not-a-voice" as never),
  );

  const response = await s.app.inject({
    method: "POST",
    url: "/api/bots/ranch/voice/speak",
    headers: s.first,
    payload: { messageId: "reply" },
  });
  expect(response.statusCode).toBe(400);
  expect(response.json().error).toBe("Choose one of the supported voices.");
  expect(unexpectedFetch).not.toHaveBeenCalled();
});

it("pins xAI Grok Voice request format and upstream error mapping", async () => {
  const requests: {
    url: string;
    method?: string;
    headers?: HeadersInit;
    body?: BodyInit | null;
  }[] = [];
  let handler: (signal?: AbortSignal | null) => Promise<Response> = async () =>
    Response.json({ value: "xai_ephemeral_token", expires_at: 1_900_000_000 });

  const voice = createGrokVoiceService({
    apiKey: "xai-secret-key",
    baseUrl: "https://api.x.ai/",
    secretTtlSeconds: 240,
    fetch: async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requests.push({
        url,
        ...(init?.method !== undefined ? { method: init.method } : {}),
        ...(init?.headers !== undefined ? { headers: init.headers } : {}),
        ...(init?.body !== undefined ? { body: init.body } : {}),
      });
      return handler(init?.signal);
    },
  });

  const input = { voice: "eve" as const, instructions: "Speak plainly.", tools: [] };
  await voice.realtimeSession(input);
  expect(requests).toEqual([
    {
      url: "https://api.x.ai/v1/realtime/client_secrets",
      method: "POST",
      headers: {
        Authorization: "Bearer xai-secret-key",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ expires_after: { seconds: 240 } }),
    },
  ]);

  for (const [status, expectedStatus, expectedMessage] of [
    [401, 502, "xAI refused the configured API key. Check XAI_API_KEY."],
    [429, 503, "xAI is limiting Grok Voice requests right now. Try again shortly."],
    [500, 502, "xAI could not handle the Grok Voice request (HTTP 500)."],
  ] as const) {
    handler = async () => new Response("upstream detail xai-secret-key", { status });
    await expect(voice.realtimeSession(input)).rejects.toMatchObject({
      statusCode: expectedStatus,
      message: expectedMessage,
    });
  }

  handler = async () => new Response("not-json", { status: 200 });
  await expect(voice.realtimeSession(input)).rejects.toMatchObject({
    statusCode: 502,
    message: "xAI returned an unreadable Grok Voice session.",
  });

  handler = async () => {
    throw new TypeError("fetch failed");
  };
  await expect(voice.realtimeSession(input)).rejects.toMatchObject({
    statusCode: 502,
    message: "WildBots could not reach xAI for Grok Voice. Try again.",
  });
});

it("reports 504 when an OpenAI or xAI voice response body stalls past the timeout", async () => {
  const stalledFetch: typeof fetch = async (_input, init) => {
    const signal = init?.signal;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        signal?.addEventListener(
          "abort",
          () => controller.error(signal.reason ?? new Error("aborted")),
          { once: true },
        );
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const openai = createDirectVoiceService({
    apiKey: "sk-test-timeout",
    timeoutMs: 40,
    fetch: stalledFetch,
  });
  await expect(
    openai.realtimeSession({ voice: "cedar", instructions: "Hello.", tools: [] }),
  ).rejects.toMatchObject({
    statusCode: 504,
    message: "OpenAI did not answer the voice request in time. Try again.",
  });

  const grok = createGrokVoiceService({
    apiKey: "xai-test-timeout",
    timeoutMs: 40,
    fetch: stalledFetch,
  });
  await expect(
    grok.realtimeSession({ voice: "eve", instructions: "Hello.", tools: [] }),
  ).rejects.toMatchObject({
    statusCode: 504,
    message: "xAI did not answer the Grok Voice request in time. Try again.",
  });
});

it("accepts message IDs up to 512 chars on voice speak and formats MAX_VOICE_BYTES in direct voice", async () => {
  const s = await setup();
  const longMsgId = "msg-" + "x".repeat(350);
  s.conversation.mockResolvedValueOnce(
    conversationFixture({
      botId: "ranch",
      messages: [{ id: longMsgId, role: "assistant", text: "Hello there." }],
    }),
  );
  const speak = await s.app.inject({
    method: "POST",
    url: "/api/bots/ranch/voice/speak",
    headers: s.first,
    payload: { messageId: longMsgId },
  });
  expect(speak.statusCode).toBe(200);

  const directVoice = createDirectVoiceService({ apiKey: "sk-test" });
  await expect(
    directVoice.transcribeVoice("ranch", {
      mime: "audio/webm",
      data: Buffer.alloc(MAX_VOICE_BYTES + 1),
    }),
  ).rejects.toMatchObject({
    statusCode: 413,
    message: `Audio recordings must be ${formatBytes(MAX_VOICE_BYTES)} or smaller.`,
  });
});
