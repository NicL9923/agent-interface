import { setImmediate } from "node:timers/promises";
import { InvalidInput, NotFound } from "../../shared/errors.js";
import type { ManagedBotRecord } from "../../shared/harness.js";
import {
  HISTORY_PAGE_SIZE,
  SEARCH_PAGE_SIZE,
  type HistoryPage,
  type SearchCursor,
  type SearchHit,
  type UsageSummary,
} from "../../shared/discovery.js";
import type {
  ExperienceRequest,
  ExperienceRequester,
  ExperienceResult,
  MemoryDocument,
  ProfileMemory,
  RoutinePreview,
} from "../../shared/experience.js";
import type { RoutineOutput, RoutineResult } from "../../shared/collaboration.js";
import type { MemoryKind } from "../../shared/memory.js";
import type { Message, ModelProvider } from "../../shared/types.js";
import {
  firstRoutineTime,
  nextRecurringRoutineTime,
  parseNativeSchedule,
} from "../native-routine-schedule.js";
import type { NativeTrial } from "../store-native-routines.js";
import { memoryEntryDigest } from "../store-memory.js";
import type { TranscriptMessage } from "../store-transcripts.js";
import type { Store } from "../store.js";

const MAX_PREVIEW_RUNS = 5;

export async function searchNativeTranscripts(
  store: Store,
  bots: readonly Pick<ManagedBotRecord, "id" | "name">[],
  query: string,
  before: (SearchCursor & { bot: string }) | undefined,
  readable: (botId: string, seq: number) => boolean,
): Promise<SearchHit[]> {
  const names = new Map(bots.map((bot) => [bot.id, bot.name]));
  const hits = [];
  let cursor = before;
  do {
    let next: typeof before;
    hits.push(
      ...store.transcripts.search([...names.keys()], query, {
        limit: SEARCH_PAGE_SIZE + 1 - hits.length,
        chronological: true,
        ...(cursor !== undefined ? { before: cursor } : {}),
        highlight: false,
        readable,
        resume: (position) => {
          next = position;
        },
      }),
    );
    if (!next) break;
    await setImmediate();
    cursor = next;
  } while (hits.length <= SEARCH_PAGE_SIZE);
  return hits.map((hit) => ({
    botId: hit.botId,
    botName: names.get(hit.botId)!,
    sessionId: hit.botId,
    title: names.get(hit.botId)!,
    snippet: store.secrets.redactForBot(hit.botId, hit.snippet),
    messageId: hit.messageId,
    seq: hit.seq,
    order: hit.order,
    ...(hit.createdAt ? { updatedAt: hit.createdAt } : {}),
  }));
}

const publicMessage = ({
  seq: _seq,
  updatedAt: _updatedAt,
  sourceRuntime: _source,
  sourceRowId: _row,
  ...message
}: TranscriptMessage): Message => message;

function previewSchedule(
  botId: string,
  schedule: string,
  timezone: string,
  nowMs: number,
): RoutinePreview {
  const parsed = parseNativeSchedule(schedule);
  const first = firstRoutineTime(parsed.kind, parsed.expression, timezone, nowMs);
  if (parsed.kind === "once") {
    return {
      botId,
      schedule,
      timezone,
      kind: "once",
      nextRuns: [new Date(first).toISOString()],
    };
  }
  const runs: string[] = [new Date(first).toISOString()];
  let cursor = first;
  for (let i = 1; i < MAX_PREVIEW_RUNS; i++) {
    try {
      cursor = nextRecurringRoutineTime(parsed.kind, parsed.expression, timezone, cursor, cursor);
      runs.push(new Date(cursor).toISOString());
    } catch {
      break;
    }
  }
  return {
    botId,
    schedule,
    timezone,
    kind: parsed.kind,
    nextRuns: runs,
  };
}

export interface NativeExperienceOptions {
  store: Store;
  requireBot: (id: string) => ManagedBotRecord;
  isBusy: (botId: string) => boolean;
  runRoutineNow: (routineId: string, trial: NativeTrial) => void;
  routineResults: (botId: string, routineId: string) => Promise<RoutineResult[]>;
  routineOutput: (botId: string, routineId: string, resultId: string) => Promise<RoutineOutput>;
  modelProviders?: (botId: string) => Promise<ModelProvider[]>;
  now?: () => number;
}

/**
 * Native implementation of `Runtime.experienceRequest` backed by SQLite memory, transcripts,
 * and the native routine scheduler.
 */
export function createNativeExperienceHandler({
  store,
  requireBot,
  isBusy,
  runRoutineNow,
  routineResults,
  routineOutput,
  modelProviders,
  now = Date.now,
}: NativeExperienceOptions): ExperienceRequester {
  function buildMemoryDocument(botId: string, kind: MemoryKind): MemoryDocument {
    const settings = store.memory.settings(botId);
    const active = store.memory.listEntries(botId, "active").filter((entry) => entry.kind === kind);
    const entries = active.map((entry) => ({
      id: memoryEntryDigest(entry.id),
      text: entry.content,
    }));
    const charCount = entries.reduce((sum, entry) => sum + Array.from(entry.text).length, 0);
    return {
      target: kind,
      label: kind === "memory" ? "Assistant memory" : "About the people",
      revision: store.memory.documentRevision(botId, kind),
      enabled: true,
      entries,
      charLimit: settings.memoryCharBudget,
      charCount,
    };
  }

  function buildProfileMemory(bot: ManagedBotRecord, refreshTarget?: MemoryKind): ProfileMemory {
    const documents = [buildMemoryDocument(bot.id, "memory"), buildMemoryDocument(bot.id, "user")];
    const busy = isBusy(bot.id);
    const refreshed = refreshTarget
      ? documents.find((doc) => doc.target === refreshTarget)
      : undefined;
    return {
      botId: bot.id,
      profile: bot.id,
      scope: "profile",
      owner: "WildBots",
      documents,
      notice:
        "Saved in WildBots for this assistant. Changes apply at the next turn without resetting chat history.",
      ...(refreshed
        ? {
            refresh: {
              revision: refreshed.revision,
              state: busy ? "pending" : "next_turn",
              busy,
              message: busy
                ? "Saved. The current reply will finish first, then the next turn uses this updated memory."
                : "Saved. The next turn will use this updated memory.",
            },
          }
        : {}),
    };
  }

  function buildUsage(botId: string, days: number): UsageSummary {
    const cutoff = now() - days * 86_400_000;
    const sessions = store.transcripts.countAssistantTurns([botId], cutoff);
    const unmetered = store.usage.countUnmeteredRuns(botId, cutoff);
    const metered = store.usage.summarize(botId, cutoff);
    const { cachedInputTokens, estimatedCost, unpricedTurns } = store.usage.extras(botId, cutoff);
    const partial = unmetered > 0 || (estimatedCost !== null && unpricedTurns > 0);
    const notice = [
      metered.turns === 0
        ? "No token usage recorded in this window."
        : "Token totals come from metered turns.",
      ...(unmetered > 0 ? ["Earlier unmetered turns are omitted."] : []),
      estimatedCost === null
        ? "These providers did not report dollar costs."
        : "Estimates are the provider's own and can differ from an invoice.",
    ].join(" ");
    return {
      botId,
      days,
      sessions,
      inputTokens: metered.inputTokens,
      cachedInputTokens,
      outputTokens: metered.outputTokens,
      bySource: store.usage.bySource(botId, cutoff),
      actualCost: null,
      estimatedCost,
      partial,
      notice,
    };
  }

  return async <R extends ExperienceRequest>(
    input: R,
  ): Promise<ExperienceResult<R["operation"]>> => {
    const bot = requireBot(input.profile);
    switch (input.operation) {
      case "memory":
        return buildProfileMemory(bot) as ExperienceResult<R["operation"]>;

      case "save_memory": {
        store.memory.replaceEntriesByKind(
          bot.id,
          input.target,
          input.entries,
          input.revision,
          "human",
        );
        return buildProfileMemory(bot, input.target) as ExperienceResult<R["operation"]>;
      }

      case "delete_memory": {
        store.memory.retireEntryByDigest(
          bot.id,
          input.target,
          input.entryId,
          input.revision,
          "human",
        );
        return buildProfileMemory(bot, input.target) as ExperienceResult<R["operation"]>;
      }

      case "search": {
        const before = input.before && { ...input.before, bot: bot.id };
        const results = await searchNativeTranscripts(
          store,
          [bot],
          input.query,
          before,
          input.readable,
        );
        return results as ExperienceResult<R["operation"]>;
      }

      case "history": {
        const result = store.transcripts.historyPage(
          bot.id,
          input.offset,
          HISTORY_PAGE_SIZE,
          input.messageId,
          input.afterSeq,
        );
        const { targetMessageId, ...restResult } = result;
        const page: HistoryPage = {
          ...restResult,
          ...(targetMessageId !== undefined ? { targetMessageId } : {}),
          botId: bot.id,
          sessionId: input.sessionId,
          messages: result.messages.map(publicMessage),
        };
        return page as ExperienceResult<R["operation"]>;
      }

      case "preview": {
        const timezone =
          input.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
        return previewSchedule(bot.id, input.schedule, timezone, now()) as ExperienceResult<
          R["operation"]
        >;
      }

      case "run":
      case "run_receipt": {
        const { requestId, senderId, routineId } = input;
        const read = () =>
          store.nativeRoutines.trialReceipt(requestId, senderId, routineId, bot.id);
        const previous = read();
        if (previous) return previous as ExperienceResult<R["operation"]>;
        if (input.operation === "run_receipt") throw new NotFound("Run receipt not found.");
        runRoutineNow(routineId, { requestId, senderId, botId: bot.id });
        return read()! as ExperienceResult<R["operation"]>;
      }

      case "routine_results":
        return (await routineResults(bot.id, input.routineId)) as ExperienceResult<R["operation"]>;

      case "routine_output":
        return (await routineOutput(bot.id, input.routineId, input.resultId)) as ExperienceResult<
          R["operation"]
        >;

      case "usage":
        return buildUsage(bot.id, input.days) as ExperienceResult<R["operation"]>;

      case "model_names": {
        const displayMap = new Map<string, string>();
        if (modelProviders) {
          try {
            for (const provider of await modelProviders(bot.id)) {
              for (const model of provider.models) {
                if (model.name) displayMap.set(`${provider.id}\0${model.id}`, model.name);
              }
            }
          } catch {
            /* Fall back to null names when provider catalogues are unavailable. */
          }
        }
        return {
          names: input.models.map(({ provider, model }) => ({
            provider,
            model,
            name: displayMap.get(`${provider}\0${model}`) ?? null,
          })),
        } as ExperienceResult<R["operation"]>;
      }

      default:
        throw new InvalidInput("Unknown experience operation.");
    }
  };
}
