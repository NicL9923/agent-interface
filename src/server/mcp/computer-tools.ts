import { z } from "zod";
import { screenshotResult, toolFailure } from "./mac-tools.js";
import { mcpInputSchema } from "./schema.js";
import {
  jsonResult,
  type McpBotContext,
  type McpToolDefinition,
  type McpToolProvider,
  type McpToolResult,
} from "./tool-types.js";

export class ComputerLeaseError extends Error {
  constructor(
    readonly code: "timed_out" | "handoff_active" | "control_changed",
    message: string,
  ) {
    super(message);
  }
}

type Operation<T> = (signal: AbortSignal) => Promise<T>;

/** Longest a human desktop handoff may remain open before timing out (10 minutes). */
export const COMPUTER_HANDOFF_TIMEOUT_MS = 10 * 60_000;

/** One instance per shared computer. Operations settle only after the host can safely accept new input. */
export class ComputerLeaseLock {
  private tail = Promise.resolve();
  private handoffActive = false;
  private handoffEpoch = 0;
  private readonly leaseTtlMs: number;
  private readonly handoffTtlMs: number;

  constructor({ leaseTtlMs = 60_000, handoffTtlMs = COMPUTER_HANDOFF_TIMEOUT_MS } = {}) {
    for (const ttl of [leaseTtlMs, handoffTtlMs]) {
      if (!Number.isInteger(ttl) || ttl < 1 || ttl > 2_147_483_647)
        throw new RangeError(
          "Computer lease timeouts must be whole milliseconds from 1 to 2147483647.",
        );
    }
    this.leaseTtlMs = leaseTtlMs;
    this.handoffTtlMs = handoffTtlMs;
  }

  run<T>(operation: Operation<T>, signal?: AbortSignal, externalEpoch?: () => number): Promise<T> {
    return this.enqueue(
      operation,
      this.leaseTtlMs,
      "The computer action timed out.",
      signal,
      externalEpoch,
    );
  }

  runHandoff<T>(operation: Operation<T>, signal?: AbortSignal): Promise<T> {
    return this.enqueue(
      async (lease) => {
        this.handoffActive = true;
        this.handoffEpoch++;
        try {
          return await operation(lease);
        } finally {
          this.handoffActive = false;
        }
      },
      this.handoffTtlMs,
      "The computer handoff timed out.",
      signal,
    );
  }

  private async enqueue<T>(
    operation: Operation<T>,
    ttl: number,
    timeoutMessage: string,
    signal?: AbortSignal,
    externalEpoch?: () => number,
  ): Promise<T> {
    signal?.throwIfAborted();
    if (this.handoffActive)
      throw new ComputerLeaseError(
        "handoff_active",
        "The household computer is waiting for a person to hand back control.",
      );
    const epoch = this.handoffEpoch;
    const admittedExternal = externalEpoch?.();
    const deadline = new AbortController();
    const lease = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
    const job = this.tail.then(async () => {
      lease.throwIfAborted();
      if (epoch !== this.handoffEpoch || (externalEpoch && externalEpoch() !== admittedExternal))
        throw new ComputerLeaseError(
          "control_changed",
          "Computer control changed. Take a fresh screenshot or page snapshot before acting.",
        );
      const timer = setTimeout(
        () => deadline.abort(new ComputerLeaseError("timed_out", timeoutMessage)),
        ttl,
      );
      try {
        const result = await operation(lease);
        lease.throwIfAborted();
        return result;
      } finally {
        clearTimeout(timer);
      }
    });
    // Tell the caller about expiry immediately, but wait for the backend to stop before passing the lease on.
    this.tail = job.then(
      () => {},
      () => {},
    );
    return new Promise<T>((resolve, reject) => {
      const abort = () =>
        reject(
          lease.reason instanceof Error
            ? lease.reason
            : new DOMException("The operation was aborted.", "AbortError"),
        );
      lease.addEventListener("abort", abort, { once: true });
      void job.then(resolve, reject).finally(() => lease.removeEventListener("abort", abort));
    });
  }
}

const empty = z.strictObject({});
const coordinate = (edge: string) =>
  z.number().int().min(0).describe(`Pixels from the ${edge} edge of the latest screenshot.`);
const computerActions = {
  computer_status: {
    description: "Check the household computer and browser status.",
    schema: empty,
  },
  computer_screenshot: {
    description: "Capture the household computer's current screen.",
    schema: empty,
  },
  computer_click: {
    description:
      "Click a point on the household computer. Use coordinates from a fresh screenshot.",
    schema: z.strictObject({
      x: coordinate("left"),
      y: coordinate("top"),
      button: z.enum(["left", "middle", "right"]).optional().describe("Defaults to left."),
    }),
  },
  computer_type: {
    description: "Type text into the focused application.",
    schema: z.strictObject({ text: z.string().describe("The exact text to type.") }),
  },
  computer_key: {
    description: "Press a key or shortcut on the household computer.",
    schema: z.strictObject({
      key: z.string().min(1).describe("A key or combination, such as Enter or ctrl+l."),
    }),
  },
  computer_scroll: {
    description: "Scroll the household computer by signed horizontal and vertical pixel deltas.",
    schema: z.strictObject({
      deltaX: z.number().int().optional().describe("Pixels right, or left if negative."),
      deltaY: z.number().int().describe("Pixels down, or up if negative."),
    }),
  },
  browser_navigate: {
    description: "Open an HTTP or HTTPS URL in the household browser.",
    schema: z.strictObject({
      url: z.url({ protocol: /^https?$/ }).describe("A full http or https address."),
    }),
  },
  browser_snapshot: {
    description: "Read a structured snapshot of the current browser page.",
    schema: empty,
  },
};

type ActionName = keyof typeof computerActions;
export type ComputerAction = {
  [Name in ActionName]: { name: Name; args: z.infer<(typeof computerActions)[Name]["schema"]> };
}[ActionName];

/** Adapter for the configured shared desktop or browser. It owns the host's admission and URL policy. */
export interface ComputerBackend {
  /**
   * Honor aborts and settle only once the operation can no longer change the host. For remote
   * actions, that means confirmed cancellation or recovery, even if the client socket is gone.
   * Screenshots return pngBase64 and may include width and height.
   */
  execute(
    action: ComputerAction,
    ctx: McpBotContext,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>>;
  /** Monotonic generation incremented on manual takeover/release so queued actions go stale. */
  controlGeneration?(): number;
}

export type ComputerHandoffOutcome =
  | "handed_back"
  | "declined"
  | "cancelled"
  | "timed_out"
  | "no_person"
  | "computer_unavailable"
  | "user_replied_in_chat";
export type ComputerHandoffRequest = (
  ctx: McpBotContext,
  card: { reason: string; whatToDo: string },
  signal: AbortSignal,
) => Promise<ComputerHandoffOutcome>;

const handoffName = "computer_request_handoff";
const visibleCardTextPattern =
  // oxlint-disable-next-line no-control-regex -- control characters are exactly what this refuses
  /^[^\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]{1,500}$/;
const cardText = (limit: number) =>
  z
    .string()
    .overwrite((value) => value.trim().replace(/\s+/g, " "))
    .min(1)
    .max(limit)
    // Validate visible characters at runtime rather than advertising a JS-only \uXXXX regex
    // pattern in JSON Schema, which RE2/Go JSON Schema validators reject.
    .refine((value) => visibleCardTextPattern.test(value), "Use visible characters.");
const handoffSchema = z.strictObject({
  reason: cardText(200).describe("Why you need a person, at most 200 characters."),
  what_to_do: cardText(300).describe("The step for them to do, at most 300 characters."),
});
const handoffDefinition: McpToolDefinition = {
  name: handoffName,
  description:
    "Ask a person in WildBots to take over the household computer. Wait for them to hand it back or decline. Ask them to enter passwords or codes on the computer itself.",
  inputSchema: mcpInputSchema(handoffSchema, handoffName),
};
const definitions: McpToolDefinition[] = Object.entries(computerActions).map(
  ([name, { description, schema }]) => ({
    name,
    description,
    inputSchema: mcpInputSchema(schema, name),
  }),
);
const configuredDefinitions = [...definitions, handoffDefinition];
/** Looking is all an unattended session that must not act may do with the computer. */
const LOOK_ONLY: readonly string[] = ["computer_status", "computer_screenshot", "browser_snapshot"];

/** The one lock for the household computer, shared by the computer and vault tools. */
export const sharedComputerLock = new ComputerLeaseLock();

const handoffMessages = {
  declined: "The person chose Not now. Continue without this step or tell them what it blocks.",
  cancelled: "The handoff closed. Do not continue the step that needed a person.",
  timed_out: "Nobody took over the household computer before the handoff timed out.",
  no_person: "Nobody is waiting in this WildBots conversation to take over.",
  computer_unavailable: "The household computer cannot be taken over right now.",
  user_replied_in_chat: "The person replied in chat. Read their message before continuing.",
};

export function createComputerMcpTools({
  backend,
  lock = sharedComputerLock,
  onHandoffRequest,
  lookOnly,
  assertSession,
}: {
  backend: ComputerBackend;
  /** Throws when the assistant's session is no longer valid. Checked after waiting for a turn. */
  assertSession?: (ctx: McpBotContext) => void;
  lock?: ComputerLeaseLock;
  /** True when this session may watch the computer but not click, type or open a page. */
  lookOnly?: (ctx: McpBotContext) => boolean;
  /** Check that a person can see the card. Settle only when they no longer hold control. */
  onHandoffRequest?: ComputerHandoffRequest;
}) {
  return {
    listTools: (_ctx?: McpBotContext) => (onHandoffRequest ? configuredDefinitions : definitions),
    async callTool(
      ctx: McpBotContext,
      name: string,
      args: Record<string, unknown>,
      signal?: AbortSignal,
    ): Promise<McpToolResult> {
      try {
        if (name === handoffName) {
          if (!onHandoffRequest)
            return toolFailure("computer_unavailable", handoffMessages.computer_unavailable);
          if (ctx.scheduled !== false || !ctx.sessionKey)
            return toolFailure("no_person", handoffMessages.no_person);
          const card = handoffSchema.safeParse(args);
          if (!card.success)
            return toolFailure(
              "invalid_arguments",
              card.error.issues[0]?.message ?? "Invalid arguments.",
            );
          const outcome = await lock.runHandoff((lease) => {
            assertSession?.(ctx);
            return onHandoffRequest(
              ctx,
              {
                reason: card.data.reason,
                whatToDo: card.data.what_to_do,
              },
              lease,
            );
          }, signal);
          return outcome === "handed_back"
            ? jsonResult({
                success: true,
                status: outcome,
                next: "Take a fresh screenshot or page snapshot, then check whether the step is done.",
              })
            : toolFailure(outcome, handoffMessages[outcome]);
        }
        if (!Object.hasOwn(computerActions, name))
          return toolFailure("unknown_tool", "Unknown computer tool.");
        if (!LOOK_ONLY.includes(name) && lookOnly?.(ctx))
          return toolFailure(
            "not_allowed",
            "Nobody is watching and this work can read private mail or calendars, so it may only look at the computer. Tell the person what you would have done.",
          );
        const action = computerActions[name as ActionName];
        const parsed = action.schema.safeParse(args === undefined ? {} : args);
        if (!parsed.success)
          return toolFailure(
            "invalid_arguments",
            parsed.error.issues[0]?.message ?? "Invalid arguments.",
          );
        // The matching schema validates the arguments for each action name.
        const command = { name, args: parsed.data } as ComputerAction;
        const value = await lock.run(
          (lease) => {
            assertSession?.(ctx);
            return backend.execute(command, ctx, lease);
          },
          signal,
          backend.controlGeneration ? () => backend.controlGeneration!() : undefined,
        );
        return name === "computer_screenshot"
          ? screenshotResult(value)
          : jsonResult({ ok: true, value });
      } catch (error) {
        if (signal?.aborted) return toolFailure("cancelled", "The computer action was cancelled.");
        if (error instanceof ComputerLeaseError) return toolFailure(error.code, error.message);
        return toolFailure(
          "failed",
          error instanceof Error ? error.message : "The computer action failed.",
        );
      }
    },
  } satisfies McpToolProvider;
}
