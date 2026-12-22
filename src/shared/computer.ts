export interface ComputerStatus {
  available: boolean;
  running: boolean;
  browserReady: boolean;
  label: string;
  reason?: string;
  control: {
    kind: "bot" | "human" | "idle";
    botId?: string;
    name?: string;
    mine?: boolean;
    /** The screen that has the input, told only to the member who holds control. */
    viewerId?: string;
  };
  /** target is blank when this person may not use the shell. confirmationRequired asks for a fresh sign-in first. */
  terminal: { available: boolean; target: string; reason?: string; confirmationRequired?: boolean };
}

export interface ComputerAttachment {
  ticket: string;
  path: string;
  viewerId: string;
}

export type ComputerRequest =
  | { action: "status"; actorId?: string; actorName?: string }
  | { action: "observe"; actorId: string; actorName: string; viewerId?: string }
  | {
      action: "take" | "release";
      actorId: string;
      actorName: string;
      viewerId: string;
      /** Takes control from another member who holds it. */
      override?: boolean;
    }
  /** Not now on an assistant's handoff request. */
  | {
      action: "handoff";
      decision: "decline";
      profile: string;
      requestId: string;
      epoch: string;
      sessionId: string;
      actorId: string;
      actorName: string;
    };

/**
 * An assistant asking a person to take over the household computer.
 */
export interface ComputerHandoff {
  epoch: string;
  sessionId: string;
  reason: string;
  whatToDo: string;
}
export type ComputerHandoffResult = { status: "ok" | "expired" };

export interface ComputerStreamTicket {
  path: string;
  expiresAt: string;
  viewerId?: string;
  sessionId?: string;
  target?: string;
}

/**
 * Narrow display transport contract satisfied by both `ws.WebSocket` and `RfbBridge`.
 */
export interface DisplayBridge {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: import("ws").RawData): void;
  send(data: import("ws").RawData, options: { binary?: boolean }): void;
  close(code?: number, data?: string | Buffer): void;
  terminate(): void;
  pause(): void;
  resume(): void;
  on(event: "open", listener: () => void): this;
  on(event: "message", listener: (data: import("ws").RawData, isBinary: boolean) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  once(event: "open", listener: () => void): this;
  once(event: "message", listener: (data: import("ws").RawData, isBinary: boolean) => void): this;
  once(event: "error", listener: (error: Error) => void): this;
  once(event: "close", listener: (code: number, reason: Buffer) => void): this;
}
