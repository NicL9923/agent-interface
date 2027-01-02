import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../src/server/app.js";
import { loadConfig } from "../src/server/config.js";
import { fileSigner } from "../src/server/file-signer.js";
import type {
  HarnessDriver,
  HarnessDriverId,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../src/server/harness/driver.js";
import { composeServerRuntime } from "../src/server/native-harness.js";
import { Store } from "../src/server/store.js";

/**
 * A made-up household on the real server, for walking the app by hand on web, a simulator or both at once:
 *
 *   pnpm run build && pnpm exec tsx e2e/household.ts [PORT]
 *
 * Everything is real (store, queue, group chats, routines, the WildBots MCP tools) except the model, which follows
 * the first word it knows in a message, listed in SCRIPT. Nothing leaves this machine and the data goes with the
 * process. `server.ts` stays the browser suite's server: it is smaller, faster and resets between tests.
 *
 * Faults are posted to the control port, PORT + 1. Each stays until /ok:
 *   /ok  /unreachable (every request is cut)  /error?status=503  /slow?ms=4000  /streams (event streams are cut)
 *   /signed-out (once: ends every session)  /provider?state=ok|down|signed-out|quota
 */

const PORT = Number(process.argv[2] ?? process.env.PORT ?? 4310);
const DAY = 86_400_000;

type Provider = "ok" | "down" | "signed-out" | "quota";
let provider: Provider = "ok";
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const fence = (kind: string, value: unknown) =>
  `\n\n\`\`\`${kind}\n${JSON.stringify(value)}\n\`\`\`\n`;

const LONG = [
  "## Fence walk, north to south",
  "The wire is sound from the road to the creek. Three posts lean, and the gate by the trough drags.",
  "| Post | Side | State | What it needs |\n| --- | --- | --- | --- |\n| 4 | North | Leaning | Tamp and brace |\n| 11 | East | Loose wire | Two staples |\n| 19 | Creek | Rotten at the base | A new cedar post before spring |",
  "### What to bring\n\n- A tamping bar\n- Staples, one box\n- One cedar post, 7 ft\n- Gloves",
  "```sh\n# how the camera log was read\ncat gate.log | grep -v latched | sort | uniq -c | sort -rn | head -20\n```",
  "1. Start at the road.\n2. Do the brace first, since the wire pulls on it.\n3. Hang the gate last.",
  "> The gate has dragged since the October rain, so the hinge side has probably sunk.",
  ...Array.from(
    { length: 8 },
    (_, at) =>
      `Section ${at + 1}. The ground stays soft along this stretch, so give each post a day after tamping before the wire goes back on. See [the co-op's guide](https://example.com/posts) for the depth.`,
  ),
  "That is everything. The creek post is the one that cannot wait.",
].join("\n\n");

const CARDS = fence("agent-ui", {
  version: 1,
  cards: [
    {
      id: "saturday",
      type: "checklist",
      title: "Saturday chores",
      items: [
        { id: "feed", text: "Feed the horses" },
        { id: "trough", text: "Scrub the trough" },
        { id: "gate", text: "Oil the gate hinge" },
      ],
    },
    {
      id: "trip",
      type: "itinerary",
      title: "Trip to the lake",
      items: [
        { id: "leave", title: "Leave home", time: "8:00 AM", detail: "Pack the cooler first." },
        {
          id: "lunch",
          title: "Lunch at the dock",
          time: "12:30 PM",
          url: "https://example.com/dock",
        },
      ],
    },
    {
      id: "vet",
      type: "event",
      title: "Vet visit",
      start: "2027-01-09T09:00:00-06:00",
      end: "2027-01-09T10:00:00-06:00",
      location: "Barn",
      description: "Yearly shots.",
    },
    {
      id: "reply",
      type: "email",
      title: "Reply to Sam",
      to: ["sam@example.com"],
      subject: "Saturday",
      body: "Hi Sam,\n\nSaturday at nine works for us.\n\nThanks",
    },
  ],
});

const FORM = fence("agent-ui", {
  version: 1,
  cards: [
    {
      id: "party",
      type: "form",
      title: "Birthday plans",
      description: "A few things only you know.",
      submitLabel: "Send answers",
      fields: [
        { id: "who", label: "Whose birthday", kind: "text", required: true },
        { id: "guests", label: "Guests", kind: "number", value: "8" },
        { id: "day", label: "Day", kind: "date" },
        {
          id: "place",
          label: "Where",
          kind: "choice",
          options: ["Home", "The park", "Skating rink"],
        },
        { id: "food", label: "Food", kind: "multi", options: ["Pizza", "Tacos", "Cake"] },
        { id: "gifts", label: "Gifts welcome", kind: "toggle", value: true },
        { id: "notes", label: "Anything else", kind: "textarea" },
      ],
    },
  ],
});

const VIEW = fence("wildbots-html", {
  version: 1,
  title: "Hay calculator",
  html: "<!doctype html><html lang=en><body><label>Bales <input id=b type=number min=0 value=12></label><p id=d role=status>24 days</p><script>b.oninput=()=>d.textContent=Number(b.value)*2+' days'</script></body></html>",
});

type Questions = Extract<HarnessEvent, { type: "question.asked" }>["questions"];
/** What a script line can do in its turn. */
interface Hands {
  say: (text: string, ms?: number) => Promise<void>;
  tool: (name: string, args: unknown, output: string, ms?: number) => Promise<void>;
  /** One of the app's own tools. */
  mcp: (name: string, args: unknown) => Promise<string>;
  ask: (questions: Questions) => Promise<Record<string, string>>;
}

const SCRIPT: Record<string, (hands: Hands) => Promise<void>> = {
  long: async ({ say, tool }) => {
    await say("I'll read the gate log and the notes from last time. ");
    await tool("Read", { file_path: "notes/fence.md" }, "Post 4 leans. Post 19 is soft.", 1500);
    await tool("Bash", { command: "cat gate.log" }, "latched\n".repeat(60), 2500);
    await say(LONG, 60);
  },
  approve: async ({ say, mcp }) => {
    await say("I have the note ready. I need your OK before it goes out. ");
    const answer = await mcp("action_confirm", {
      kind: "send_email",
      title: "Email the feed store",
      summary: "Orders eight bags of feed for Friday pickup.",
      target: "orders@example.com",
      fields: [
        { label: "Subject", value: "Friday pickup" },
        {
          label: "Message",
          value: "Eight bags of the 12% pellet for Friday, please. We will bring the trailer.",
        },
      ],
    });
    await say(
      /approved/.test(answer) ? "Sent. They open at eight." : "Understood, I did not send it.",
    );
  },
  question: async ({ say, ask }) => {
    const answers = await ask([
      {
        id: "day",
        header: "Day",
        question: "Which day should I book the farrier?",
        options: ["Friday (Recommended)", "Saturday", "Next week"],
      },
    ]);
    await say(`Booked for ${Object.values(answers).join(", ")}.`);
  },
  questions: async ({ say, ask }) => {
    const answers = await ask([
      {
        id: "horses",
        header: "Horses",
        question: "Which horses need shoes?",
        options: ["Biscuit", "Juniper", "Waylon"],
        multiple: true,
      },
      { id: "note", header: "Note", question: "Anything the farrier should know?" },
    ]);
    await say(`Noted: ${Object.values(answers).join("; ")}.`);
  },
  login: async ({ say, mcp }) => {
    const answer = await mcp("vault_request_login", {
      origin: "https://feed.example.com",
      label: "Feed store",
      purpose: "To check when the order will be ready.",
    });
    await say(`The sign-in request came back: ${answer.slice(0, 200)}`);
  },
  secret: async ({ say, mcp }) => {
    const answer = await mcp("secret_request", {
      name: "weather_key",
      prompt: "The key for the weather station.",
    });
    await say(`The request came back: ${answer.slice(0, 200)}`);
  },
  cards: async ({ say }) => say(`Here is the weekend.${CARDS}`, 5),
  form: async ({ say }) => say(`Tell me a little about the party.${FORM}`, 5),
  view: async ({ say }) => say(`Twelve bales last 24 days.${VIEW}`, 5),
  file: async ({ say, mcp }) => {
    await mcp("file_share", {
      name: "feed-plan.md",
      content: "# Feed plan\n\nEight bags on Friday.\n",
    });
    await mcp("file_share", { name: "feed-counts.csv", content: "week,bags\n1,8\n2,7\n3,9\n" });
    await say("I put the feed plan and the counts in Outputs.");
  },
  groceries: async ({ say, mcp }) => {
    await mcp("list_add", { list: "Groceries", items: ["Milk", "Eggs", "Coffee, dark roast"] });
    await say("Milk, eggs and coffee are on Groceries.");
  },
  remind: async ({ say, mcp }) => {
    const answer = await mcp("reminder_create", {
      text: "Call the vet",
      at: new Date(Date.now() + 120_000).toISOString(),
    });
    await say(`Reminder: ${answer.slice(0, 200)}`);
  },
  fail: async ({ say }) => {
    await say("Checking the camera now. ");
    throw new Error("The gate camera did not answer.");
  },
  silent: async () => pause(3_600_000),
};

/** One scripted session. Its tools are the app's own, called over MCP as a model's would be. */
class Session implements HarnessSession {
  readonly providerSessionId = `demo-${randomUUID()}`;
  #listeners = new Set<(event: HarnessEvent) => void>();
  #answers = new Map<string, (answers: Record<string, string>) => void>();
  #stopped = new Set<string>();
  #calls = new AbortController();
  #said = "";

  constructor(
    readonly id: string,
    private readonly spec: HarnessSessionSpec,
  ) {}

  events(listener: (event: HarnessEvent) => void) {
    this.#listeners.add(listener);
    listener({ type: "session.ready", providerSessionId: this.providerSessionId });
    return () => this.#listeners.delete(listener);
  }
  #emit(event: HarnessEvent) {
    for (const listener of this.#listeners) listener(event);
  }
  async startTurn(input: HarnessTurnInput) {
    this.#said = "";
    this.#emit({ type: "turn.started", turnId: input.turnId });
    void this.#play(input).catch((error: unknown) => {
      if (this.#stopped.has(input.turnId)) return;
      const message = error instanceof Error ? error.message : String(error);
      this.#emit({ type: "turn.failed", turnId: input.turnId, message });
    });
  }
  async steer(input: HarnessTurnInput) {
    this.#said += "";
    this.#emit({
      type: "text.delta",
      turnId: input.turnId,
      delta: `\n\nGot it, adding that: ${input.text.slice(-120)}\n\n`,
    });
  }
  async answerQuestion(requestId: string, answers: Record<string, string>) {
    this.#answers.get(requestId)?.(answers);
    this.#answers.delete(requestId);
  }
  async interrupt(turnId?: string) {
    this.#calls.abort();
    this.#calls = new AbortController();
    if (!turnId) return;
    this.#stopped.add(turnId);
    this.#emit({ type: "turn.completed", turnId, text: this.#said, stopReason: "interrupted" });
  }
  async close() {
    this.#calls.abort();
  }

  async #say(turnId: string, text: string, ms = 35) {
    for (const word of text.split(/(?<=\s)/)) {
      if (this.#stopped.has(turnId)) return;
      this.#said += word;
      this.#emit({ type: "text.delta", turnId, delta: word });
      await pause(ms);
    }
  }
  async #tool(turnId: string, name: string, args: unknown, output: string, ms = 900) {
    const callId = randomUUID();
    this.#emit({ type: "tool.started", turnId, callId, name, arguments: JSON.stringify(args) });
    await pause(ms);
    this.#emit({ type: "tool.completed", turnId, callId, name, output });
  }
  /** Calls one of the app's own tools and returns what it answered. */
  async #mcp(turnId: string, name: string, args: unknown): Promise<string> {
    const server = this.spec.mcpServers?.find((one) => one.name === "wildbots");
    if (!server?.url) throw new Error("This session has no WildBots tools.");
    const callId = randomUUID();
    const tool = `mcp__wildbots__${name}`;
    this.#emit({
      type: "tool.started",
      turnId,
      callId,
      name: tool,
      arguments: JSON.stringify(args),
    });
    const ask = (method: string, params: unknown, id?: number) =>
      fetch(server.url!, {
        method: "POST",
        headers: {
          ...server.headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: this.#calls.signal,
      });
    await ask(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "demo", version: "1" },
      },
      1,
    );
    const raw = await (await ask("tools/call", { name, arguments: args }, 2)).text();
    // A call that waits for a person comes back as an event stream.
    const json = raw.trimStart().startsWith("{")
      ? raw
      : (raw
          .split("\n")
          .filter((line) => line.startsWith("data: {"))
          .at(-1)
          ?.slice(6) ?? "{}");
    const reply = JSON.parse(json) as {
      result?: { content?: { text?: string }[] };
      error?: { message: string };
    };
    const output = reply.result?.content?.[0]?.text ?? reply.error?.message ?? "";
    this.#emit({ type: "tool.completed", turnId, callId, name: tool, output });
    return output;
  }
  async #ask(turnId: string, questions: Questions) {
    const requestId = randomUUID();
    const answers = new Promise<Record<string, string>>((resolve) =>
      this.#answers.set(requestId, resolve),
    );
    this.#emit({
      type: "question.asked",
      turnId,
      requestId,
      title: "A quick question",
      prompt: questions[0]?.question ?? "",
      questions,
    });
    return answers;
  }

  async #play({ turnId, text, attachments }: HarnessTurnInput) {
    await pause(400);
    if (provider === "down") throw new Error("connect ECONNREFUSED: the provider did not answer");
    if (provider === "signed-out") throw new Error("401 Unauthorized: please sign in again");
    if (provider === "quota") throw new Error("429 Too Many Requests: usage limit reached");
    this.#emit({ type: "reasoning.delta", turnId, delta: "Working out what was asked for." });
    // The newest line only: a fresh session's first prompt carries the conversation so far.
    const wanted = (text.trim().split("\n").at(-1) ?? "").toLowerCase();
    const step = Object.keys(SCRIPT).find((word) => new RegExp(`\\b${word}\\b`).test(wanted));
    if (attachments?.length)
      await this.#say(turnId, `I can see ${attachments.map((file) => file.name).join(", ")}. `);
    const handler = step ? SCRIPT[step] : undefined;
    if (handler) await handler(this.#hands(turnId));
    else {
      await this.#tool(turnId, "Bash", { command: "ls barn" }, "feed\nhalters\ntack");
      await this.#say(
        turnId,
        "Morning. The feed is stocked, and the halters are on the second hook by the door.",
      );
    }
    if (this.#stopped.has(turnId)) return;
    this.#emit({
      type: "usage.reported",
      turnId,
      inputTokens: 1200,
      outputTokens: 240,
      contextTokens: 18_000,
      contextWindow: 200_000,
    });
    this.#emit({ type: "turn.completed", turnId, text: this.#said, stopReason: "end_turn" });
  }
  #hands(turnId: string): Hands {
    return {
      say: (text: string, ms?: number) => this.#say(turnId, text, ms),
      tool: (name: string, args: unknown, output: string, ms?: number) =>
        this.#tool(turnId, name, args, output, ms),
      mcp: (name: string, args: unknown) => this.#mcp(turnId, name, args),
      ask: (questions: Questions) => this.#ask(turnId, questions),
    };
  }
}

class Driver implements HarnessDriver {
  readonly capabilities;
  constructor(
    readonly id: HarnessDriverId,
    readonly displayName: string,
    nativeSteering: boolean,
    private readonly models: string[],
  ) {
    this.capabilities = {
      nativeSteering,
      resumable: true,
      supportsMcp: true,
      supportsImages: true,
      supportsReasoning: true,
      supportsSpeed: true,
    };
  }
  auth = {
    status: async () =>
      provider === "signed-out"
        ? { state: "signed_out" as const, detail: "Sign in again." }
        : provider === "down"
          ? { state: "unavailable" as const, detail: "Could not reach the provider." }
          : { state: "connected" as const, accountLabel: "household@example.com" },
    startLogin: async () => {
      let finish!: (status: { state: "connected"; accountLabel: string }) => void;
      const completion = new Promise<{ state: "connected"; accountLabel: string }>(
        (resolve) => (finish = resolve),
      );
      return {
        kind: "device_code" as const,
        url: "https://example.com/device",
        userCode: "WILD-BOTS",
        expiresAt: Date.now() + 90_000,
        // Never finishes until /provider?state=ok, so waiting, expiry and leaving can be walked.
        completion: (async () => {
          while (provider !== "ok") await pause(500);
          finish({ state: "connected", accountLabel: "household@example.com" });
          return completion;
        })(),
        cancel: async () => {},
      };
    },
    logout: async () => {},
  };
  async probe() {
    return provider === "down"
      ? { available: false, reason: "The provider did not answer." }
      : { available: true, version: "1.0.0" };
  }
  async listModels() {
    return [
      {
        id: this.id === "codex" ? "openai" : "anthropic",
        name: this.displayName,
        authenticated: provider !== "signed-out",
        models: this.models.map((name) => ({
          id: name.toLowerCase().replaceAll(" ", "-"),
          name,
          available: true,
        })),
      },
    ];
  }
  async openSession(spec: HarnessSessionSpec) {
    return new Session(spec.sessionKey, spec);
  }
}

const directory = mkdtempSync(join(tmpdir(), "wildbots-household-"));
const firstPreview = readdirSync("public/voice-previews")[0];
if (!firstPreview) throw new Error("Expected at least one voice preview file.");
const speech = readFileSync(join("public/voice-previews", firstPreview));
// Keep voice HTTP requests local. Read-aloud uses a socket, stubbed separately below.
process.env.OPENAI_API_KEY = "demo-key-that-reaches-nothing";
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  if (["127.0.0.1", "localhost"].includes(url.hostname)) return realFetch(input, init);
  if (provider !== "ok") throw new TypeError("fetch failed");
  if (url.pathname === "/v1/audio/transcriptions") {
    await pause(800);
    return Response.json({ text: "Remind me to check the north gate" });
  }
  if (url.pathname === "/v1/realtime/client_secrets")
    return Response.json({ value: "ek_demo", expires_at: Math.floor(Date.now() / 1000) + 600 });
  throw new TypeError(`The demo household does not reach ${url.hostname}.`);
};

const origin = `http://127.0.0.1:${PORT}`;
const config = loadConfig({
  LOCAL_DEV_AUTH: "true",
  HOST: "127.0.0.1",
  PORT: String(PORT),
  APP_DATABASE: join(directory, "app.sqlite"),
  LOG_LEVEL: "warn",
  WILDBOTS_FALLBACK_ENABLED: "false",
});
const store = new Store(config.database);
process.env.DEMO_KEY = "demo-key-that-reaches-nothing";
for (const [id, label, vendor, harness] of [
  ["claude-household", "Claude household", "anthropic", "claude-code"],
  ["codex-household", "Codex household", "openai", "codex"],
] as const)
  store.managedBots.upsertCredential({
    id,
    label,
    vendor,
    kind: "api_key",
    envVar: "DEMO_KEY",
    allowedHarnesses: [harness],
  });

const drivers = {
  "claude-code": new Driver("claude-code", "Claude Code", false, [
    "Claude Opus 5.6",
    "Claude Sonnet 5.6",
    "Claude Haiku 5.5",
  ]),
  codex: new Driver("codex", "Codex", true, ["GPT-6.3 Astra", "GPT-6 Luna"]),
};
const server = await composeServerRuntime({
  config,
  store,
  files: fileSigner(store.files.fileKeys()),
  drivers,
});
server.runtime.synthesizeVoice = async () => {
  if (provider !== "ok") throw new Error("Speech unavailable.");
  return { data: speech, mime: "audio/mp4", provider: "openai" };
};
const { app, macs } = await createApp(config, server.runtime, {
  store,
  probeHarnesses: server.probeHarnesses,
  providerAccounts: server.providerAccounts,
  google: server.google,
  closeServices: () => server.close(),
});
server.attachMacs(macs);
server.attachLog(app.log);

type Fault =
  | { kind: "ok" | "unreachable" | "streams" }
  | { kind: "error"; status: number }
  | { kind: "slow"; ms: number };
let fault: Fault = { kind: "ok" };
const streams = new Set<() => void>();
app.addHook("onRequest", async (request, reply) => {
  const path = new URL(request.url, origin).pathname;
  const stream = path.endsWith("/events");
  if (fault.kind === "unreachable" || (fault.kind === "streams" && stream)) {
    reply.hijack();
    request.raw.socket.destroy();
    return;
  }
  if (stream) {
    const cut = () => request.raw.socket.destroy();
    streams.add(cut);
    request.raw.on("close", () => streams.delete(cut));
  }
  if (!path.startsWith("/api/")) return;
  if (fault.kind === "slow") await pause(fault.ms);
  if (fault.kind === "error") return reply.code(fault.status).send({ error: "Demo failure." });
});

// Seeded through the same routes the app uses, as the first of the two local members.
async function seed() {
  const signedIn = await app.inject({
    method: "POST",
    url: "/api/auth/local",
    headers: { origin },
    payload: { member: "one" },
  });
  const sessionCookie = signedIn.cookies[0]?.value;
  if (!sessionCookie) throw new Error("Expected local sign-in to set a session cookie.");
  const headers = {
    origin,
    cookie: `session=${sessionCookie}`,
    "x-csrf-token": signedIn.json<{ csrfToken: string }>().csrfToken,
  };
  const post = async <T>(url: string, payload: object) => {
    const response = await app.inject({ method: "POST", url: `/api${url}`, headers, payload });
    if (response.statusCode >= 300)
      throw new Error(`Seeding ${url}: ${response.statusCode} ${response.body}`);
    return response.json<T>();
  };
  const bot = (
    name: string,
    description: string,
    shared: boolean,
    harness: string,
    model: string,
  ) =>
    post<{ id: string }>("/bots", {
      name,
      description,
      instructions: `You are ${name}.`,
      model,
      harness,
      shared,
    });
  const ranch = await bot(
    "Ranch Hand",
    "Fences, tanks and gates",
    true,
    "claude-code",
    "claude-opus-5.6",
  );
  const cook = await bot("Trail Cook", "Meals and groceries", true, "codex", "gpt-6.3-astra");
  await bot("Scout", "Your own helper", false, "claude-code", "claude-sonnet-5.6");
  await post("/groups", {
    requestId: randomUUID(),
    name: "Supper club",
    botIds: [ranch.id, cook.id],
  });
  await post("/tasks", {
    botId: ranch.id,
    title: "Choose a latch for the north gate",
    followUpAt: new Date(Date.now() - DAY).toISOString(),
  });
  await post("/reminders", {
    text: "Move the hay before the rain",
    at: new Date(Date.now() + DAY).toISOString(),
  });
  await post(`/bots/${ranch.id}/messages`, {
    requestId: randomUUID(),
    text: "How is the barn?",
    attachments: [],
  });
}

await app.listen({ host: config.host, port: PORT });
await seed();

const control = createServer((request, response) => {
  const { pathname, searchParams } = new URL(request.url ?? "/", "http://localhost");
  const cutStreams = () => streams.forEach((cut) => cut());
  const faults: Record<string, () => void> = {
    "/ok": () => {
      fault = { kind: "ok" };
      provider = "ok";
    },
    "/unreachable": () => {
      fault = { kind: "unreachable" };
      cutStreams();
    },
    "/streams": () => {
      fault = { kind: "streams" };
      cutStreams();
    },
    "/error": () => (fault = { kind: "error", status: Number(searchParams.get("status") ?? 503) }),
    "/slow": () => (fault = { kind: "slow", ms: Number(searchParams.get("ms") ?? 4000) }),
    "/provider": () => (provider = (searchParams.get("state") ?? "ok") as Provider),
    "/signed-out": () => {
      store.db.exec("DELETE FROM sessions; DELETE FROM native_sessions");
      cutStreams();
    },
  };
  const apply = request.method === "POST" ? faults[pathname] : undefined;
  apply?.();
  response.writeHead(apply ? 200 : 404).end(`${JSON.stringify({ fault, provider })}\n`);
});
control.listen(PORT + 1, "127.0.0.1");
process.stdout.write(`Demo household at ${origin}, faults at http://127.0.0.1:${PORT + 1}\n`);

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => {
    control.close();
    control.closeAllConnections();
    void app.close().finally(() => {
      rmSync(directory, { recursive: true, force: true });
      process.exit(0);
    });
  });
