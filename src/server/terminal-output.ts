/** How long the terminal host gathers a burst of PTY output into one message after sending one. */
export const OUTPUT_WINDOW_MS = 12;
/** The most output one message carries; a larger burst goes out as soon as it reaches this. */
export const OUTPUT_MAX_CHARS = 16 * 1024;

/**
 * Joins bursts of PTY output into fewer, larger messages. Output after a quiet spell goes out at
 * once, so a keystroke's echo is never held; output arriving within `windowMs` of the last message
 * waits for the window to close, or until it reaches `maxChars`. `cat` of a large file or a build log
 * then costs tens of messages a second instead of one per PTY read.
 *
 * `flush` sends whatever is waiting at once, as before the attachment ends.
 */
export function coalesceOutput(
  send: (text: string) => void,
  { windowMs = OUTPUT_WINDOW_MS, maxChars = OUTPUT_MAX_CHARS } = {},
) {
  let waiting = "";
  let window: ReturnType<typeof setTimeout> | undefined;
  const close = () => {
    window = undefined;
    if (!waiting) return;
    const text = waiting;
    waiting = "";
    send(text);
    // Output kept coming, so the next part of the burst gathers too.
    window = setTimeout(close, windowMs);
  };
  return {
    write(text: string) {
      if (!text) return;
      if (!window) {
        if (text.length <= maxChars) {
          send(text);
        } else {
          for (let offset = 0; offset < text.length; offset += maxChars) {
            send(text.slice(offset, offset + maxChars));
          }
        }
        window = setTimeout(close, windowMs);
        return;
      }
      waiting += text;
      while (waiting.length >= maxChars) {
        send(waiting.slice(0, maxChars));
        waiting = waiting.slice(maxChars);
      }
    },
    flush() {
      clearTimeout(window);
      window = undefined;
      if (!waiting) return;
      const text = waiting;
      waiting = "";
      send(text);
    },
  };
}
