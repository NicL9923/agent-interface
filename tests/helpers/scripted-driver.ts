import { randomUUID } from "node:crypto";
import type {
  HarnessDriver,
  HarnessDriverId,
  HarnessEvent,
  HarnessSession,
  HarnessSessionSpec,
  HarnessTurnInput,
} from "../../src/server/harness/driver.js";

/** One harness session whose turns finish only when the test says so. */
export class ScriptedSession implements HarnessSession {
  private listener: ((event: HarnessEvent) => void) | undefined;
  readonly providerSessionId = `provider-${randomUUID()}`;
  readonly turns: HarnessTurnInput[] = [];
  readonly steers: HarnessTurnInput[] = [];
  steer?: (input: HarnessTurnInput) => Promise<void>;

  constructor(
    readonly id: string,
    steering: boolean,
  ) {
    if (steering)
      this.steer = async (input) => {
        this.steers.push(input);
      };
  }
  events(listener: (event: HarnessEvent) => void) {
    this.listener = listener;
    return () => {
      this.listener = undefined;
    };
  }
  async startTurn(input: HarnessTurnInput) {
    this.turns.push(input);
    this.listener?.({ type: "turn.started", turnId: input.turnId });
  }
  complete(text: string) {
    const turn = this.turns.at(-1);
    if (!turn || !this.listener) throw new Error("No turn is running.");
    this.listener({ type: "text.delta", turnId: turn.turnId, delta: text });
    this.listener({ type: "turn.completed", turnId: turn.turnId, text, stopReason: "end_turn" });
  }
  async answerQuestion(): Promise<never> {
    throw new Error("ScriptedSession was asked to answer a question.");
  }
  async interrupt(): Promise<never> {
    throw new Error("ScriptedSession was asked to interrupt.");
  }
  async close() {}
}

/** A native harness: Claude Code and Pi queue a busy send, Codex steers it into the running turn. */
export class ScriptedDriver implements HarnessDriver {
  readonly displayName: string;
  readonly capabilities;
  readonly opened: { spec: HarnessSessionSpec; session: ScriptedSession }[] = [];

  constructor(
    readonly id: HarnessDriverId,
    nativeSteering: boolean,
  ) {
    this.displayName = id;
    this.capabilities = {
      nativeSteering,
      resumable: true,
      supportsMcp: true,
      supportsImages: true,
      supportsReasoning: false,
      supportsSpeed: false,
    };
  }
  async probe() {
    return { available: true, version: "1.0.0" };
  }
  async listModels() {
    return [];
  }
  async openSession(spec: HarnessSessionSpec) {
    // Read the way a driver writes its MCP config, which is when the WildBots session is minted.
    const session = new ScriptedSession(spec.sessionKey, this.capabilities.nativeSteering);
    this.opened.push({ spec: JSON.parse(JSON.stringify(spec)) as HarnessSessionSpec, session });
    return session;
  }
  get session() {
    const session = this.opened.at(-1)?.session;
    if (!session) throw new Error(`${this.id} has no session.`);
    return session;
  }
}
