/** The newest call for each transcript, so an earlier call's frames never cut a later one short. */
const calls = new WeakMap<Element, number>();

/**
 * A finished turn off screen is not laid out or painted (`content-visibility` in styles.css), so until
 * it has been laid out once it stands at a guessed height. Call this before measuring or jumping to
 * something in the transcript: every turn takes its real height at once, and the browser remembers it
 * for when the turn is skipped again, which needs the two frames waited here.
 */
export function renderTurns(transcript: Element) {
  const call = (calls.get(transcript) ?? 0) + 1;
  calls.set(transcript, call);
  transcript.setAttribute("data-render-turns", "");
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      if (calls.get(transcript) === call) transcript.removeAttribute("data-render-turns");
    }),
  );
}
