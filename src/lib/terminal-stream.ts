/**
 * Where a terminal page is in its attachment's output: the stream the server named and the offset
 * reached, counted in UTF-16 code units of output written. A reconnect that names both gets only
 * what it missed, while the server still holds it.
 */
export type TerminalPosition = { stream: string; offset: number };

/** The terminal attachment address with the resume request: the stream and offset held, or a new stream. */
export function terminalResumeUrl(url: string, position: TerminalPosition | null) {
  const next = new URL(url);
  next.searchParams.set("stream", position?.stream ?? "new");
  if (position) next.searchParams.set("offset", String(position.offset));
  else next.searchParams.delete("offset");
  return next.href;
}

/**
 * The server's first message on a resumable attachment. `resumed` is false for a fresh attachment,
 * whose tmux client redraws the screen: the page clears what an earlier attachment left first.
 */
export function attachedMessage(
  message: Record<string, unknown>,
): (TerminalPosition & { resumed: boolean }) | undefined {
  if (
    message.type !== "attached" ||
    typeof message.stream !== "string" ||
    typeof message.offset !== "number" ||
    !Number.isSafeInteger(message.offset) ||
    message.offset < 0
  )
    return undefined;
  return { stream: message.stream, offset: message.offset, resumed: message.resumed === true };
}
