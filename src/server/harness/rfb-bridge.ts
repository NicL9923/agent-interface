import { EventEmitter } from "node:events";
import { createConnection, type Socket } from "node:net";
import WebSocket, { type RawData } from "ws";
import type { DisplayBridge } from "../computer.js";
import { RfbInputFilter } from "./rfb-input.js";

/**
 * Bridges raw RFB bytes from the VNC server's owner-only Unix socket (`Xtigervnc`) to the
 * `DisplayBridge` interface expected by `src/server/computer.ts` (`/api/computer/desktop/ws`) — no
 * `websockify` binary needed. Input passes only while `mayInput` says so.
 */
export class RfbBridge extends EventEmitter implements DisplayBridge {
  readyState: number = WebSocket.CONNECTING;
  private socket: Socket;
  private closeCode = 1000;
  private destroyTimer?: ReturnType<typeof setTimeout> | undefined;
  private readonly input: RfbInputFilter;

  constructor(socketPath: string, mayInput: () => boolean) {
    super();
    this.input = new RfbInputFilter(mayInput);
    this.socket = createConnection({ path: socketPath });
    this.socket.on("connect", () => {
      if (this.readyState !== WebSocket.CONNECTING) return;
      this.readyState = WebSocket.OPEN;
      this.emit("open");
    });
    this.socket.on("data", (chunk: Buffer) => {
      if (this.readyState !== WebSocket.OPEN) return;
      this.emit("message", chunk, true);
    });
    this.socket.on("error", (error: Error) => {
      this.emit("error", error);
    });
    this.socket.on("close", () => {
      if (this.destroyTimer) {
        clearTimeout(this.destroyTimer);
        this.destroyTimer = undefined;
      }
      const wasClosed = this.readyState === WebSocket.CLOSED;
      this.readyState = WebSocket.CLOSED;
      if (!wasClosed) this.emit("close", this.closeCode, Buffer.alloc(0));
    });
  }

  get bufferedAmount(): number {
    return this.socket.writableLength;
  }

  pause() {
    if (this.readyState !== WebSocket.CLOSED && !this.socket.destroyed) this.socket.pause();
  }

  resume() {
    if (this.readyState !== WebSocket.CLOSED && !this.socket.destroyed) this.socket.resume();
  }

  send(data: RawData, _options?: { binary?: boolean }) {
    if (this.readyState !== WebSocket.OPEN) return;
    const bytes = Array.isArray(data)
      ? Buffer.concat(data)
      : data instanceof ArrayBuffer
        ? Buffer.from(data)
        : Buffer.from(data as Uint8Array);
    const allowed = this.input.push(bytes);
    if (!allowed) {
      this.closeCode = 1008;
      this.socket.destroy();
      return;
    }
    if (allowed.length) this.socket.write(allowed);
  }

  close(code = 1000) {
    if (this.readyState === WebSocket.CLOSED || this.readyState === WebSocket.CLOSING) return;
    this.closeCode = code;
    this.readyState = WebSocket.CLOSING;
    this.socket.end();
    this.destroyTimer = setTimeout(() => {
      this.destroyTimer = undefined;
      if (!this.socket.destroyed) this.socket.destroy();
    }, 500);
    this.destroyTimer.unref?.();
  }

  terminate() {
    if (this.destroyTimer) {
      clearTimeout(this.destroyTimer);
      this.destroyTimer = undefined;
    }
    if (this.readyState === WebSocket.CLOSED) return;
    if (this.readyState !== WebSocket.CLOSING) {
      this.closeCode = 1006;
      this.readyState = WebSocket.CLOSING;
    }
    if (!this.socket.destroyed) this.socket.destroy();
  }
}
