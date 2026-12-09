import { EventEmitter } from "node:events";
import { createConnection, type Socket } from "node:net";
import WebSocket, { type RawData } from "ws";
import type { DisplayBridge } from "../../shared/computer.js";

/**
 * Bridges raw RFB bytes from a loopback TCP VNC server (`Xtigervnc`) to the `DisplayBridge`
 * interface expected by `src/server/computer.ts` (`/api/computer/desktop/ws`) — no `websockify` binary needed.
 */
export class TcpRfbBridge extends EventEmitter implements DisplayBridge {
  readyState: number = WebSocket.CONNECTING;
  private socket: Socket;
  private closeCode = 1000;
  private destroyTimer?: ReturnType<typeof setTimeout>;

  constructor(host: string, port: number) {
    super();
    this.socket = createConnection({ host, port });
    this.socket.setNoDelay(true);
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
    if (Buffer.isBuffer(data)) this.socket.write(data);
    else if (Array.isArray(data)) this.socket.write(Buffer.concat(data));
    else if (data instanceof ArrayBuffer) this.socket.write(Buffer.from(data));
    else this.socket.write(Buffer.from(data as Uint8Array));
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
    this.readyState = WebSocket.CLOSED;
    this.socket.destroy();
  }
}
