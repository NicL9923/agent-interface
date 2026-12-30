/**
 * Reads a desktop viewer's side of the RFB protocol, so keyboard, pointer and clipboard input from
 * someone who is only watching never reaches the display server.
 *
 * Every forwarded byte has to be framed exactly as TigerVNC frames it, or input could ride inside
 * a message that looks harmless. So anything this does not know ends the connection, and the one
 * optional encoding that changes a message's length is never negotiated.
 */

const maxMessage = 256 * 1024 + 16;
const extendedMouseButtons = -316;
const clipboardCaps = 1 << 24;
const versions = new Set(["RFB 003.003\n", "RFB 003.007\n", "RFB 003.008\n"]);

type Message = {
  length: number;
  /** "watch" always passes; "input" only from the person in control; "drop" never. */
  kind: "watch" | "input" | "drop";
};

/** The message at the start of `data`, "more" until enough has arrived, or undefined if unknown. */
function message(data: Buffer): Message | "more" | undefined {
  const sized = (header: number, length: () => number, kind: Message["kind"]) =>
    data.length < header ? ("more" as const) : { length: length(), kind };
  const tag = data[0];
  if (tag === undefined) return undefined;
  switch (tag) {
    case 0: // SetPixelFormat
      return { length: 20, kind: "watch" };
    case 2: // SetEncodings
      return sized(4, () => 4 + 4 * data.readUInt16BE(2), "watch");
    case 3: // FramebufferUpdateRequest
      return { length: 10, kind: "watch" };
    case 4: // KeyEvent
      return { length: 8, kind: "input" };
    case 5: // PointerEvent
      return { length: 6, kind: "input" };
    case 6: {
      // ClientCutText. A negative length is the extended form, whose first word is its flags.
      if (data.length < 8) return "more";
      const signed = data.readInt32BE(4);
      const length = 8 + Math.abs(signed);
      if (signed >= 0 || signed > -4) return { length, kind: "input" };
      if (data.length < 12) return "more";
      const flags = data.readUInt32BE(8);
      // The viewer's clipboard abilities, which noVNC sends even while watching. No text in it.
      let formats = 0;
      for (let bit = 0; bit < 16; bit++) if (flags & (1 << bit)) formats++;
      const caps = Boolean(flags & clipboardCaps) && -signed === 4 + 4 * formats;
      return { length, kind: caps ? "watch" : "input" };
    }
    case 150: // EnableContinuousUpdates
      return { length: 10, kind: "watch" };
    case 248: // ClientFence
      return sized(9, () => 9 + data.readUInt8(8), "watch");
    case 250: // xvp: shut down or reboot the host
      return { length: 4, kind: "drop" };
    case 251: // SetDesktopSize
      return sized(8, () => 8 + 16 * data.readUInt8(6), "input");
    case 255: // QEMU: only the extended key event
      if (data.length < 2) return "more";
      return data[1] === 0 ? { length: 12, kind: "input" } : undefined;
    default:
      return undefined;
  }
}

/** The same SetEncodings message without the encoding that widens pointer events. */
function plainPointerEncodings(data: Buffer): Buffer {
  const kept: number[] = [];
  for (let offset = 4; offset < data.length; offset += 4) {
    const encoding = data.readInt32BE(offset);
    if (encoding !== extendedMouseButtons) kept.push(encoding);
  }
  const out = Buffer.alloc(4 + 4 * kept.length);
  out[0] = 2;
  out.writeUInt16BE(kept.length, 2);
  kept.forEach((encoding, index) => out.writeInt32BE(encoding, 4 + 4 * index));
  return out;
}

export class RfbInputFilter {
  private phase: "version" | "security" | "init" | "messages" = "version";
  private buffered: Buffer = Buffer.alloc(0);

  constructor(private readonly mayInput: () => boolean) {}

  /** The bytes to forward, or undefined when the viewer sent something that cannot be followed. */
  push(chunk: Buffer): Buffer | undefined {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    const forward: Buffer[] = [];
    const take = (length: number) => {
      const head = this.buffered.subarray(0, length);
      this.buffered = this.buffered.subarray(length);
      return head;
    };
    while (this.buffered.length) {
      if (this.phase === "version") {
        if (this.buffered.length < 12) break;
        const version = take(12);
        const text = version.toString("latin1");
        if (!versions.has(text)) return undefined;
        // Protocol 3.3 has no security choice; the server decides it.
        this.phase = text === "RFB 003.003\n" ? "init" : "security";
        forward.push(version);
      } else if (this.phase === "security") {
        // Only "None" is offered: the socket's permissions are the authentication.
        if (this.buffered[0] !== 1) return undefined;
        forward.push(take(1));
        this.phase = "init";
      } else if (this.phase === "init") {
        forward.push(take(1));
        this.phase = "messages";
      } else {
        const next = message(this.buffered);
        if (next === "more") break;
        if (!next || next.length > maxMessage) return undefined;
        if (this.buffered.length < next.length) break;
        const bytes = take(next.length);
        if (next.kind === "drop" || (next.kind === "input" && !this.mayInput())) continue;
        forward.push(bytes[0] === 2 ? plainPointerEncodings(bytes) : bytes);
      }
    }
    return Buffer.concat(forward);
  }
}
