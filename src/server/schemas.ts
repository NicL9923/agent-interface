import { z } from "zod";
import { MAX_FALLBACKS, NATIVE_HARNESS_KINDS } from "../shared/harness.js";
import { MAX_MESSAGE_TEXT } from "../shared/api.js";
import { legacyMascotFamilies, mascotShape } from "../shared/avatar-legacy.js";
import { BOT_LIMITS, MODEL_FAVORITE_LIMIT, SECTION_LIMITS } from "../shared/limits.js";
import { CLOCK_24H_REGEX, isValidIanaTimezone } from "../shared/main-assistant.js";
import type { LearningSettingsUpdate } from "../shared/memory.js";
import type { QueueEditRequest, QueueListRequest, QueueReorderRequest } from "../shared/queue.js";
import {
  avatarAccessories,
  avatarEyes,
  avatarEyewear,
  avatarFinishes,
  avatarFlairs,
  avatarHeadwear,
  avatarMouths,
  avatarPatterns,
  avatarShapes,
  avatarVibes,
  wispCoreStyles,
  wispEyes,
  wispStrokeStyles,
  wispVariants,
} from "../shared/types.js";
import type { Avatar, BotInput, FileRef, Preferences, PreferencesPatch } from "../shared/types.js";
import { MAX_MIME_LENGTH } from "../shared/uploads.js";

// Request schemas whose output is a shared type. Only the server validates, so zod stays out of
// the client bundle; the checks at the end keep each schema and its type in step.
export const id = z.string().min(1).max(200);
export const messageIdSchema = z.string().min(1).max(512);
export const fileRef = z.object({
  id: z
    .string()
    .min(1)
    .max(8192)
    // `v2.<key id>.<body>.<signature>` since the app signs with its own key, or the earlier `<body>.<signature>`.
    .regex(
      /^(?:v2\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/,
    ),
  name: z.string().max(255),
  mime: z.string().min(1).max(MAX_MIME_LENGTH),
  size: z.number().optional(),
  url: z.string().optional(),
});
export const apnsToken = z.string().regex(/^(?:[0-9a-fA-F]{2}){16,256}$/);
const hexColor = z.string().regex(/^#[0-9a-f]{6}$/i);
const scale = z.number().min(0.6).max(1.5).optional();
const face = {
  color: hexColor,
  eyes: z.enum(avatarEyes),
  accessory: z.enum(avatarAccessories),
  eyeWidth: scale,
  eyeHeight: scale,
  eyeSpacing: scale,
};
const geometricExtras = {
  finish: z.enum(avatarFinishes).optional(),
  accentColor: hexColor.optional(),
  pattern: z.enum(avatarPatterns).optional(),
  mouth: z.enum(avatarMouths).optional(),
  eyeColor: hexColor.optional(),
  headwear: z.enum(avatarHeadwear).optional(),
  eyewear: z.enum(avatarEyewear).optional(),
  flair: z.enum(avatarFlairs).optional(),
  vibe: z.enum(avatarVibes).optional(),
};
export const avatar = z.discriminatedUnion("mode", [
  z.object({
    mode: z.literal("geometric"),
    shape: z.enum(avatarShapes),
    ...face,
    ...geometricExtras,
  }),
  // iOS builds from before mascots were retired still save one. A mascot that release could have
  // sent is stored as its shape; any other is refused like every other bad avatar.
  z
    .object({ mode: z.literal("mascot"), family: z.enum(legacyMascotFamilies), ...face })
    .transform((value) => mascotShape(stripUndefined(value) as Parameters<typeof mascotShape>[0])),
  z.object({
    mode: z.literal("wisp"),
    variant: z.enum(wispVariants),
    color: hexColor,
    inkColor: hexColor.optional(),
    strokeStyle: z.enum(wispStrokeStyles).optional(),
    coreStyle: z.enum(wispCoreStyles).optional(),
    seed: z.number().int().min(0).max(999).optional(),
    eyes: z.enum(wispEyes).optional(),
    vibe: z.enum(avatarVibes).optional(),
  }),
  z.object({
    mode: z.literal("portrait"),
    src: z.string().regex(/^\/api\/files\//),
    origin: z.enum(["uploaded", "generated"]),
  }),
]);
export const botInput = z.object({
  fallbacks: z
    .array(
      z.strictObject({
        harness: z.enum(NATIVE_HARNESS_KINDS),
        provider: z.string().trim().min(1).max(200),
        model: z.string().trim().min(1).max(200),
        credentialId: z.string().trim().min(1).max(200),
      }),
    )
    .max(MAX_FALLBACKS)
    .nullable()
    .optional(),
  confirmModel: z.boolean().optional(),
  name: z.string().min(1).max(BOT_LIMITS.name),
  description: z.string().max(BOT_LIMITS.description).optional(),
  instructions: z.string().max(BOT_LIMITS.instructions),
  model: z.string().min(1).max(200),
  provider: z.string().min(1).max(200).optional(),
  harness: z.string().min(1).max(64).optional(),
  credentialId: id.optional(),
  enabledMcpServers: z.array(id).max(100).optional(),
  shared: z.boolean(),
  enabledTools: z.array(id).optional(),
  enabledSkills: z.array(id).optional(),
});
export const botSaveRequest = botInput.extend({
  // Making an assistant personal hides it from everyone else, so the person confirms that.
  confirmPrivate: z.boolean().optional(),
  // Sharing someone's main assistant ends it being their main one and stops its check-ins.
  confirmMainCleared: z.boolean().optional(),
});
export const clockTime = z.string().regex(CLOCK_24H_REGEX, "Enter quiet hours as HH:MM.");
const quietTime = clockTime.optional();
export const ianaTimezone = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .refine(isValidIanaTimezone, "Choose a valid IANA time zone.");
export const quietHoursSchema = z
  .object({
    start: clockTime,
    end: clockTime,
  })
  .refine((value) => value.start !== value.end, "Choose different quiet start and end times.");
const batchMinutes = z.number().int().min(0).max(60);
/** Notification settings as saved: a partial save's merged settings must pass this too. */
export const notifications = z
  .object({
    timezone: ianaTimezone,
    quietStart: quietTime,
    quietEnd: quietTime,
    batchMinutes,
  })
  .refine(
    (value) =>
      !!value.quietStart === !!value.quietEnd &&
      (!value.quietStart || value.quietStart !== value.quietEnd),
    "Choose different quiet start and end times.",
  );
export const modelFavoriteList = z
  .array(z.object({ provider: id, model: id, harness: z.string().min(1).max(64).optional() }))
  .max(MODEL_FAVORITE_LIMIT);
export const preferences = z.object({
  presentation: z.enum(["simple", "advanced"]),
  theme: z.enum(["system", "light", "dark"]),
  favorites: z.array(id).max(100),
  modelFavorites: modelFavoriteList.optional(),
  defaultBotId: id.optional(),
  sections: z
    .array(
      z.object({ id, name: z.string().max(SECTION_LIMITS.name), botIds: z.array(id).max(100) }),
    )
    .max(SECTION_LIMITS.max),
  followBots: z.array(id).max(100),
  startPage: z.enum(["today", "assistant"]).optional(),
  chatStyle: z.enum(["bubbles", "classic"]).optional(),
  ownBubble: z.enum(["tint", "solid"]).optional(),
  notifications: notifications.optional(),
  hiddenRoutineRuns: z
    .array(z.object({ botId: id, routineId: id }).strict())
    .max(500)
    .optional(),
  // --- Main assistant: server-owned, so PATCH /preferences ignores what a client sends for these. ---
  mainBotId: id.optional(),
  checkIns: z
    .object({ enabled: z.boolean(), everyHours: z.number(), timezone: z.string() })
    .strict()
    .optional(),
  morningBrief: z
    .object({ enabled: z.boolean(), timeOfDay: z.string(), timezone: z.string() })
    .strict()
    .optional(),
  mainSuggestionDismissed: z.boolean().optional(),
});
const shape = preferences.shape;
/**
 * A partial save (`application/merge-patch+json`): every field optional, `null` only where clearing is
 * allowed. The routed fields are left out, so a partial save ignores them as zod drops unknown keys.
 */
export const preferencesPatch = z.object({
  presentation: shape.presentation.optional(),
  theme: shape.theme.optional(),
  favorites: shape.favorites.optional(),
  defaultBotId: shape.defaultBotId.nullable(),
  sections: shape.sections.optional(),
  followBots: shape.followBots.optional(),
  startPage: shape.startPage.nullable(),
  chatStyle: shape.chatStyle.nullable(),
  ownBubble: shape.ownBubble.nullable(),
  // Merged into the saved settings key by key; the result is checked against `notifications`.
  notifications: z
    .object({
      timezone: ianaTimezone.optional(),
      quietStart: clockTime.nullable().optional(),
      quietEnd: clockTime.nullable().optional(),
      batchMinutes: batchMinutes.optional(),
    })
    .nullable()
    .optional(),
  hiddenRoutineRuns: shape.hiddenRoutineRuns.nullable(),
  mainSuggestionDismissed: shape.mainSuggestionDismissed.nullable(),
});

export const learningSettingsBody = z
  .object({ autoApply: z.boolean(), sharePersonalMemory: z.boolean().optional() })
  .strict();

export const queueListQuery = z.strictObject({
  includeSettled: z
    .enum(["true", "false"])
    .transform((value) => value === "true")
    .optional(),
});

export const queueEditBody = z.strictObject({
  text: z.string().max(MAX_MESSAGE_TEXT),
  expectedRevision: z.number().int().min(1).optional(),
});

export const queueReorderBody = z.union([
  z.strictObject({ beforeItemId: z.string().min(1).nullable() }),
  z.strictObject({ toEnd: z.literal(true) }),
]);

export type ExactOptional<T> = T extends readonly unknown[]
  ? { [K in keyof T]: ExactOptional<T[K]> }
  : T extends (...args: never[]) => unknown
    ? T
    : T extends object
      ? string extends keyof T
        ? { [K in keyof T]: ExactOptional<T[K]> }
        : {
            [K in keyof T as Record<string, never> extends Pick<T, K> ? never : K]: ExactOptional<
              T[K]
            >;
          } & {
            [K in keyof T as Record<string, never> extends Pick<T, K> ? K : never]?: Exclude<
              ExactOptional<T[K]>,
              undefined
            >;
          }
      : T;

/** Recursively strips keys whose value is `undefined`, matching `exactOptionalPropertyTypes` contracts. */
export function stripUndefined<T extends Record<string, unknown>>(value: T): ExactOptional<T> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue;
    out[key] = Array.isArray(entry)
      ? entry.map((item: unknown) =>
          item && typeof item === "object" && !Array.isArray(item)
            ? stripUndefined(item as Record<string, unknown>)
            : item,
        )
      : entry && typeof entry === "object"
        ? stripUndefined(entry as Record<string, unknown>)
        : entry;
  }
  return out as ExactOptional<T>;
}

type Keys<T> = T extends unknown ? keyof T : never;
type RelaxOptional<T> = T extends readonly unknown[]
  ? { [K in keyof T]: RelaxOptional<T[K]> }
  : T extends (...args: never[]) => unknown
    ? T
    : T extends object
      ? {
          [K in keyof T as Record<string, never> extends Pick<T, K> ? never : K]: RelaxOptional<
            T[K]
          >;
        } & {
          [K in keyof T as Record<string, never> extends Pick<T, K> ? K : never]?:
            | RelaxOptional<T[K]>
            | undefined;
        }
      : T;
/** True when each type is assignable to the other and every union member has the same field names. */
type Same<A, B> = [RelaxOptional<A>] extends [RelaxOptional<B>]
  ? [RelaxOptional<B>] extends [RelaxOptional<A>]
    ? [Exclude<Keys<A>, Keys<B>> | Exclude<Keys<B>, Keys<A>>] extends [never]
      ? true
      : false
    : false
  : false;
type Assert<T extends true> = T;
// A field added to a shared type but not its schema, or the reverse, fails to compile here.
export type SchemaChecks = [
  Assert<Same<z.infer<typeof avatar>, Avatar>>,
  Assert<Same<z.infer<typeof botInput>, BotInput>>,
  Assert<Same<z.infer<typeof fileRef>, FileRef>>,
  Assert<Same<z.infer<typeof preferences>, Preferences>>,
  Assert<Same<z.input<typeof preferencesPatch>, PreferencesPatch>>,
  Assert<Same<z.input<typeof learningSettingsBody>, LearningSettingsUpdate>>,
  Assert<Same<z.output<typeof queueListQuery>, QueueListRequest>>,
  Assert<Same<z.input<typeof queueEditBody>, QueueEditRequest>>,
  Assert<Same<z.input<typeof queueReorderBody>, QueueReorderRequest>>,
];
