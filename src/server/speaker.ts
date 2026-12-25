/**
 * How the server names a person to a model, and sets out what each one said. A name is account
 * data, so it is cleaned before it goes into any prompt or transcript line where it could pass for
 * another line or another speaker.
 */

const SPEAKER_NAME_MAX_CHARS = 60;
/** Line breaks, controls and direction overrides. Joiners stay: names and emoji use them. */
const LINE_BREAKING = /(?![\u200c\u200d])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
/** Punctuation that transcripts use for structure: labels, room notes and assistant marks. */
const STRUCTURAL = /[[\]<>:]|\u{1f916}/gu;

export function cleanSpeakerName(name: string | undefined): string {
  const cleaned = (name ?? "")
    .replace(LINE_BREAKING, " ")
    .replace(STRUCTURAL, " ")
    .replace(/\s+/g, " ")
    .trim();
  const clipped = Array.from(cleaned).slice(0, SPEAKER_NAME_MAX_CHARS).join("").trim();
  return /[^\s\u200c\u200d]/u.test(clipped) ? clipped : "";
}

/**
 * Text of several lines as one entry of a transcript or list: its later lines are indented, so only
 * the entry's own label starts a line.
 */
export const asOneEntry = (text: string) =>
  text.replace(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/g, "\n  ");

/** The text a harness receives: on a shared assistant it says who is talking. */
export function attributedText(
  bot: { shared: boolean },
  senderName: string | undefined,
  text: string,
): string {
  const speaker = bot.shared ? cleanSpeakerName(senderName) : "";
  return speaker ? `${speaker}: ${text}` : text;
}
