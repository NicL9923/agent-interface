import { MAX_MESSAGE_TEXT } from "./api.js";

/** Assistant configuration field limits shared across server validation, web, and iOS. */
export const BOT_LIMITS = {
  name: 100,
  description: 1_000,
  instructions: MAX_MESSAGE_TEXT,
} as const;

/** Routine field and collection limits shared across server validation, web, and iOS. */
export const ROUTINE_LIMITS = {
  name: 100,
  prompt: MAX_MESSAGE_TEXT,
  schedule: 500,
  script: 2_000,
  recipients: 20,
  rooms: 10,
  roomId: 200,
  skill: 500,
  skills: 100,
  model: 500,
  provider: 200,
  contextFromItem: 200,
  contextFrom: 100,
} as const;

/** Home section limits shared across server validation, web, and iOS. */
export const SECTION_LIMITS = {
  max: 30,
  name: 100,
} as const;

export const MODEL_FAVORITE_LIMIT = 100;

/** Clarify question answer limits shared between server validation and clients. */
export const QUESTION_LIMITS = {
  id: 200,
  answer: 10_000,
} as const;

/** Reply card state and form field limits shared across server validation, web, and iOS. */
export const REPLY_CARD_LIMITS = {
  items: 60,
  note: 2_000,
  formAnswer: 4_000,
} as const;

/** Quiet until a field reaches 90% of its limit, then a counter, then an over-limit instruction. */
export function limitMessage(
  subject: string,
  count: number,
  limit: number,
  action = "save",
): string | null {
  if (count > limit) {
    const over = count - limit;
    return `${subject} ${over.toLocaleString("en-US")} character${over === 1 ? "" : "s"} over the ${limit.toLocaleString("en-US")} limit. Shorten the text to ${action}.`;
  }
  if (count * 10 >= limit * 9) {
    return `${count.toLocaleString("en-US")} of ${limit.toLocaleString("en-US")} characters`;
  }
  return null;
}
