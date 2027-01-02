import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { checkSectionName } from "../../src/app/preferences-editing.js";
import { accountName, windowSubtitle } from "../../src/shared/account-usage.js";
import { CLIENT_ERROR_LIMITS, MAX_MESSAGE_TEXT, withoutUrlQueries } from "../../src/shared/api.js";
import { REPLY_CHIP_LIMIT } from "../../src/shared/artifacts.js";
import { GROUP_LIMITS } from "../../src/shared/collaboration.js";
import { receipt, HISTORY_PAGE_SIZE, SEARCH_QUERY_LIMIT } from "../../src/shared/discovery.js";
import { DIFF_CELL_LIMIT } from "../../src/shared/draft-diff.js";
import { withoutBotTag } from "../../src/shared/event-copy.js";
import { MAX_ACCOUNT_LABEL } from "../../src/shared/harness.js";
import {
  MAX_INLINE_UI,
  MAX_INLINE_UI_DRAFT,
  parseInlineDocument,
  sanitizeInlineDraft,
} from "../../src/shared/inline-ui.js";
import {
  BOT_LIMITS,
  MODEL_FAVORITE_LIMIT,
  REPLY_CARD_LIMITS,
  ROUTINE_LIMITS,
  SECTION_LIMITS,
} from "../../src/shared/limits.js";
import { LIST_LIMITS } from "../../src/shared/lists.js";
import { matchMembers, mentionAt } from "../../src/shared/mentions.js";
import { replyTitle } from "../../src/shared/plain-text.js";
import { REMINDER_LIMITS } from "../../src/shared/reminders.js";
import { parseReplyDocument } from "../../src/shared/reply-cards.js";
import { TASK_LIMITS } from "../../src/shared/tasks.js";
import type { Preferences, ToolCall } from "../../src/shared/types.js";
import { formatBytes, MAX_ATTACHMENTS, MAX_UPLOAD_BYTES } from "../../src/shared/uploads.js";
import { isUncertainVaultStatus, secretKey } from "../../src/shared/vault.js";
import {
  DEFAULT_GROK_TALK_VOICE,
  DEFAULT_TALK_VOICE,
  GROK_TALK_VOICES,
  MAX_HEARD_LINES,
  MAX_RECORDING_SECONDS,
  MAX_SPOKEN_BYTES,
  MAX_SPOKEN_TEXT,
  MAX_VOICE_BYTES,
  TALK_VOICES,
} from "../../src/shared/voice.js";

const vectorsPath = fileURLToPath(
  new URL("../../ios/AgentInterfaceTests/Vectors/single-source-parity.json", import.meta.url),
);
const vectors = JSON.parse(readFileSync(vectorsPath, "utf8"));
const limitsPath = fileURLToPath(
  new URL("../../ios/AgentInterfaceTests/Vectors/limits.json", import.meta.url),
);
const limitsVectors = JSON.parse(readFileSync(limitsPath, "utf8")) as Record<string, number>;

describe("single-source cross-platform parity vectors", () => {
  it("matches formatBytes", () => {
    expect(vectors.formatBytes.length).toBeGreaterThan(0);
    for (const item of vectors.formatBytes) {
      expect(formatBytes(item.bytes), item.name).toBe(item.expected);
    }
  });

  it("matches account names and windowSubtitle", () => {
    expect(vectors.accountNames.length).toBeGreaterThan(0);
    for (const item of vectors.accountNames) {
      expect(accountName(item.provider), item.provider).toBe(item.expected);
    }
    const now = Date.parse(vectors.windowSubtitle.now);
    for (const item of vectors.windowSubtitle.cases) {
      const actual = windowSubtitle(item.resetsAt, item.detail, now, "en-US") ?? null;
      expect(actual, item.name).toBe(item.expected);
    }
  });

  it("matches vault uncertainty status and secretKey", () => {
    for (const item of vectors.vaultSafety.uncertainStatus) {
      expect(isUncertainVaultStatus(item.status), `status ${item.status}`).toBe(item.expected);
    }
    for (const item of vectors.vaultSafety.secretKeys) {
      expect(
        secretKey({
          backend: item.backend ?? undefined,
          scope: item.scope ?? undefined,
          name: item.name,
        }),
        item.expected,
      ).toBe(item.expected);
    }
  });

  it("matches group mention triggers and suggestions", () => {
    for (const item of vectors.mentions.queries) {
      const result = mentionAt(item.text, item.text.length);
      expect(result ? result.query : null, item.name).toBe(item.expected);
    }
    for (const item of vectors.mentions.suggestions) {
      const handles = matchMembers(vectors.mentions.members, item.query).map(
        (member) => member.handle,
      );
      expect(handles, item.name).toEqual(item.expected);
    }
  });

  it("matches inline UI parsing and draft sanitization", () => {
    for (const item of vectors.inlineUi.parse) {
      const parsed = parseInlineDocument(item.source);
      expect(parsed?.title ?? null, item.name).toBe(item.expectedTitle);
    }
    for (const item of vectors.inlineUi.sanitizeDraft) {
      const input =
        item.raw !== undefined
          ? item.raw
          : `${item.prefix ?? ""}${(item.repeat ?? "").repeat(item.repeatCount ?? 0)}`;
      const sanitized = sanitizeInlineDraft(input);
      if (item.expectedUtf16Length !== undefined) {
        expect(sanitized?.length, item.name).toBe(item.expectedUtf16Length);
      } else {
        expect(sanitized, item.name).toBe(item.expected);
      }
    }
  });

  it("matches reply card UTF-16 length, trimming, and link rules", () => {
    for (const item of vectors.replyCards.checklistLength) {
      const text = `${item.prefix}${item.repeat.repeat(item.repeatCount)}${item.suffix}`;
      const doc = parseReplyDocument(
        JSON.stringify({
          version: 1,
          cards: [{ id: "c1", type: "checklist", title: "List", items: [{ id: "i1", text }] }],
        }),
      );
      expect(doc !== null, item.name).toBe(item.valid);
      if (item.valid && doc) {
        const card = doc.cards[0];
        expect(card?.type === "checklist" ? card.items[0]?.text : "").toBe(text.trim());
      }
    }
    for (const item of vectors.replyCards.links) {
      const doc = parseReplyDocument(
        JSON.stringify({
          version: 1,
          cards: [
            {
              id: "it1",
              type: "itinerary",
              title: "Plan",
              items: [{ id: "s1", title: "Stop", url: item.raw }],
            },
          ],
        }),
      );
      expect(doc !== null, item.name).toBe(item.valid);
      if (item.valid && doc) {
        const card = doc.cards[0];
        expect(card?.type === "itinerary" ? card.items[0]?.url : null).toBe(item.cleaned);
      }
    }
    for (const item of vectors.replyCards.eventLocationUtf16) {
      const location = item.repeat.repeat(item.repeatCount);
      const doc = parseReplyDocument(
        JSON.stringify({
          version: 1,
          cards: [
            {
              id: "ev1",
              type: "event",
              title: "Dinner",
              start: "2026-10-03T18:00:00-05:00",
              location,
            },
          ],
        }),
      );
      expect(doc !== null, item.name).toBe(item.valid);
    }
  });

  it("matches discovery replyTitle, receipt, and withoutBotTag", () => {
    for (const item of vectors.discovery.replyTitle) {
      expect(replyTitle(item.markdown), item.name).toBe(item.expected);
    }
    for (const item of vectors.discovery.receipt) {
      const call: ToolCall = {
        id: "call-1",
        name: "tool_x",
        status: item.status,
        ...(item.result !== null ? { result: item.result } : {}),
        ...(item.error !== null ? { error: item.error } : {}),
      };
      const result = receipt(call);
      expect(result.label, item.name).toBe(item.expectedLabel);
      expect(result.text, item.name).toBe(item.expectedText);
    }
    for (const item of vectors.discovery.withoutBotTag) {
      const stripped = withoutBotTag(item.raw);
      expect(stripped, item.raw).toBe(item.expected);
      expect(stripped || "Activity details", item.raw).toBe(item.activityTitle);
    }
  });

  it("matches home section name normalization and duplicate detection", () => {
    const preferences: Preferences = {
      favorites: [],
      followBots: [],
      presentation: "simple",
      theme: "system",
      sections: vectors.sectionName.existing.map((section: { id: string; name: string }) => ({
        ...section,
        botIds: [],
      })),
    };
    for (const item of vectors.sectionName.cases) {
      const raw =
        item.input !== undefined ? item.input : (item.repeat ?? "").repeat(item.repeatCount ?? 0);
      const checked = checkSectionName(preferences, raw, item.exceptId ?? undefined);
      if (item.valid) {
        expect("name" in checked ? checked.name : null, item.name).toBe(item.normalized);
      } else {
        expect("error" in checked, item.name).toBe(true);
      }
    }
  });

  it("matches crash report URL query redaction", () => {
    for (const item of vectors.crashRedaction) {
      expect(withoutUrlQueries(item.input, { stack: item.stack }), item.name).toBe(item.expected);
    }
  });

  it("matches talk voice lists and defaults", () => {
    expect([...TALK_VOICES]).toEqual(vectors.talkVoices.openai);
    expect([...GROK_TALK_VOICES]).toEqual(vectors.talkVoices.xai);
    expect(DEFAULT_TALK_VOICE).toBe(vectors.talkVoices.defaultOpenai);
    expect(DEFAULT_GROK_TALK_VOICE).toBe(vectors.talkVoices.defaultXai);
  });

  it("matches shared limits vector", () => {
    const sharedLimits: Record<string, number> = {
      accountLabelMax: MAX_ACCOUNT_LABEL,
      botDescriptionMax: BOT_LIMITS.description,
      botInstructionsMax: BOT_LIMITS.instructions,
      botNameMax: BOT_LIMITS.name,
      clientErrorMessageMax: CLIENT_ERROR_LIMITS.message,
      clientErrorReleaseMax: CLIENT_ERROR_LIMITS.release,
      clientErrorStackMax: CLIENT_ERROR_LIMITS.stack,
      diffCellLimit: DIFF_CELL_LIMIT,
      groupDefaultMaxRounds: GROUP_LIMITS.defaultMaxRounds,
      groupMaxRounds: GROUP_LIMITS.maxRounds,
      groupMessageMax: GROUP_LIMITS.maxMessage,
      groupNameMax: GROUP_LIMITS.maxName,
      groupNotesBytesMax: GROUP_LIMITS.maxNotesBytes,
      groupPurposeMax: GROUP_LIMITS.maxPurpose,
      inlineUiDraftMax: MAX_INLINE_UI_DRAFT,
      inlineUiMax: MAX_INLINE_UI,
      listItemsPerAdd: LIST_LIMITS.itemsPerAdd,
      listNameMax: LIST_LIMITS.nameMax,
      listTextMax: LIST_LIMITS.textMax,
      messageTextMax: MAX_MESSAGE_TEXT,
      modelFavoriteMax: MODEL_FAVORITE_LIMIT,
      reminderTextMax: REMINDER_LIMITS.textMax,
      replyCardFormAnswerMax: REPLY_CARD_LIMITS.formAnswer,
      replyCardNoteMax: REPLY_CARD_LIMITS.note,
      replyChipLimit: REPLY_CHIP_LIMIT,
      routineNameMax: ROUTINE_LIMITS.name,
      routinePromptMax: ROUTINE_LIMITS.prompt,
      routineScheduleMax: ROUTINE_LIMITS.schedule,
      routineScriptMax: ROUTINE_LIMITS.script,
      historyPageSize: HISTORY_PAGE_SIZE,
      searchQueryMax: SEARCH_QUERY_LIMIT,
      sectionMax: SECTION_LIMITS.max,
      sectionNameMax: SECTION_LIMITS.name,
      spokenBytesMax: MAX_SPOKEN_BYTES,
      spokenTextMax: MAX_SPOKEN_TEXT,
      talkHeardMax: MAX_HEARD_LINES,
      taskFeedbackMax: TASK_LIMITS.feedbackMax,
      taskNotesMax: TASK_LIMITS.notesMax,
      taskTitleMax: TASK_LIMITS.titleMax,
      uploadAttachmentsMax: MAX_ATTACHMENTS,
      uploadBytesMax: MAX_UPLOAD_BYTES,
      voiceBytesMax: MAX_VOICE_BYTES,
      voiceRecordingSecondsMax: MAX_RECORDING_SECONDS,
    };
    expect(sharedLimits).toEqual(limitsVectors);
  });
});
