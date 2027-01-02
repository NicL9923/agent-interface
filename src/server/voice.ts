import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { MAX_MESSAGE_TEXT } from "../shared/api.js";
import { isConversationReply } from "../shared/message-origin.js";
import type { Message, Runtime } from "../shared/types.js";
import type { VoiceTranscript } from "../shared/voice.js";
import {
  MAX_SPOKEN_BYTES,
  MAX_SPOKEN_TEXT,
  MAX_VOICE_BYTES,
  VOICE_MIMES,
} from "../shared/voice.js";
import { formatBytes } from "../shared/uploads.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { assistantNotFoundError } from "./bot-access.js";
import { readMessage } from "./conversation-view.js";
import { httpError } from "./http-error.js";
import { messageIdSchema } from "./schemas.js";

export interface VoiceAudio {
  data: Buffer;
  mime: string;
  provider?: string;
}

type VoiceRuntime = Runtime & {
  transcribeVoice?(botId: string, input: { mime: string; data: Buffer }): Promise<VoiceTranscript>;
  synthesizeVoice?(botId: string, text: string): Promise<VoiceAudio>;
};
const botParams = z.object({ id: z.string().regex(/^[A-Za-z0-9_-]{1,200}$/) });
const AUDIO_TTL = 5 * 60_000;
const MAX_CACHED_AUDIO = 2 * MAX_SPOKEN_BYTES;

/** Install after authentication and multipart plugins. Audio never becomes a shared artifact. */
export async function registerVoiceRoutes(
  app: FastifyInstance,
  runtime: VoiceRuntime,
  options: {
    now?: () => number;
    visible?: (botId: string, userId: string) => boolean;
    redact?: (message: Message, userId: string) => Promise<Message>;
  } = {},
) {
  const now = options.now ?? Date.now;
  const audio = new Map<
    string,
    {
      userId: string;
      botId: string;
      expires: number;
      data: Buffer;
      mime: string;
      messageId: string;
    }
  >();
  const busy = new Set<string>();
  const prune = () => {
    for (const [key, entry] of audio) if (entry.expires <= now()) audio.delete(key);
  };
  const cleanup = setInterval(prune, 30_000);
  cleanup.unref();
  app.addHook("onClose", async () => {
    clearInterval(cleanup);
    audio.clear();
  });
  const checkBot = async (req: FastifyRequest, botId: string) => {
    // Cached speech outlives the request that made it, so it is checked again when fetched.
    if (options.visible && !options.visible(botId, signedIn(req).id))
      throw assistantNotFoundError();
    if (!(await runtime.listBots()).some((bot) => bot.id === botId)) throw assistantNotFoundError();
  };
  const readableReply = async (req: FastifyRequest, botId: string, messageId: string) => {
    const found = await readMessage(runtime, botId, messageId);
    const raw = found && isConversationReply(found) ? found : undefined;
    const message = raw && (options.redact ? await options.redact(raw, signedIn(req).id) : raw);
    if (!message || !isConversationReply(message) || !message.text.trim())
      throw httpError(404, "Choose a completed assistant reply to listen to.");
    return message;
  };
  const operation = async <T>(req: FastifyRequest, fn: () => Promise<T>) => {
    const key = signedIn(req).id;
    if (busy.has(key))
      throw httpError(429, "A voice request is already running. Wait for it to finish.");
    busy.add(key);
    try {
      return await fn();
    } finally {
      busy.delete(key);
    }
  };
  app.post("/api/bots/:id/voice/transcribe", async (req, reply) => {
    const botId = botParams.parse(req.params).id;
    await checkBot(req, botId);
    if (!runtime.transcribeVoice)
      throw httpError(409, "Voice transcription is unavailable on this server.");
    return operation(req, async () => {
      let input: { data: Buffer; mime: string } | undefined;
      // Consume the complete multipart body before paying for transcription, so
      // extra files/fields cannot sneak past the first-file convenience API.
      for await (const part of req.parts({
        limits: { fileSize: MAX_VOICE_BYTES, files: 1, fields: 0, parts: 1 },
      })) {
        if (part.type !== "file")
          throw httpError(400, "Send one audio recording without extra fields.");
        const mime = (part.mimetype.split(";", 1)[0] ?? "").trim().toLowerCase();
        if (!VOICE_MIMES.has(mime)) {
          part.file.resume();
          throw httpError(415, "Choose a WebM, Ogg, WAV, MP4, AAC, MP3 or FLAC audio recording.");
        }
        const data = await part.toBuffer();
        if (part.file.truncated || data.length > MAX_VOICE_BYTES)
          throw httpError(
            413,
            `Audio recordings must be ${formatBytes(MAX_VOICE_BYTES)} or smaller.`,
          );
        if (!data.length) throw httpError(400, "This audio recording is empty.");
        input = { data, mime };
      }
      if (!input) throw httpError(400, "Choose an audio recording.");
      const result = await runtime.transcribeVoice!(botId, input);
      if (typeof result.text !== "string" || result.text.length > MAX_MESSAGE_TEXT)
        throw httpError(502, "The voice service returned an invalid transcript.");
      return reply.header("Cache-Control", "private, no-store").send({
        text: result.text.trim(),
        ...(typeof result.provider === "string" ? { provider: result.provider } : {}),
      });
    });
  });
  apiRoute(
    app,
    "POST /bots/:id/voice/speak",
    { body: z.object({ messageId: messageIdSchema }).strict() },
    async (req, { messageId }, reply) => {
      const botId = botParams.parse(req.params).id;
      await checkBot(req, botId);
      if (!runtime.synthesizeVoice)
        throw httpError(409, "Spoken replies are unavailable on this server.");
      return operation(req, async () => {
        const message = await readableReply(req, botId, messageId);
        if (message.id.endsWith("-inflight"))
          throw httpError(409, "Wait for this assistant reply to finish before listening.");
        if (message.text.length > MAX_SPOKEN_TEXT)
          throw httpError(400, "This reply is too long to read aloud. Ask for a shorter summary.");
        const result = await runtime.synthesizeVoice!(botId, message.text);
        const mime = (result.mime.split(";", 1)[0] ?? "").trim().toLowerCase();
        if (
          !VOICE_MIMES.has(mime) ||
          !Buffer.isBuffer(result.data) ||
          !result.data.length ||
          result.data.length > MAX_SPOKEN_BYTES
        )
          throw httpError(
            502,
            `The voice service did not return a supported audio reply under ${formatBytes(MAX_SPOKEN_BYTES)}.`,
          );
        prune();
        const userId = signedIn(req).id;
        for (const [key, entry] of audio) if (entry.userId === userId) audio.delete(key);
        let total = [...audio.values()].reduce((sum, entry) => sum + entry.data.length, 0);
        for (const [key, entry] of audio) {
          if (total + result.data.length <= MAX_CACHED_AUDIO) break;
          total -= entry.data.length;
          audio.delete(key);
        }
        const key = randomUUID(),
          expires = now() + AUDIO_TTL;
        audio.set(key, { userId, botId, messageId, data: result.data, mime, expires });
        return reply.header("Cache-Control", "private, no-store").send({
          url: `/api/voice/audio/${key}`,
          mime,
          expiresAt: new Date(expires).toISOString(),
        });
      });
    },
  );
  app.get("/api/voice/audio/:audioId", async (req, reply) => {
    const userId = signedIn(req).id;
    const { audioId } = z.object({ audioId: z.uuid() }).parse(req.params);
    prune();
    const entry = audio.get(audioId);
    if (!entry || entry.userId !== userId)
      throw httpError(404, "This audio reply expired. Request speech again.");
    audio.delete(audioId);
    await checkBot(req, entry.botId);
    await readableReply(req, entry.botId, entry.messageId);
    return reply
      .header("Cache-Control", "private, no-store")
      .header("Content-Disposition", 'inline; filename="reply.audio"')
      .type(entry.mime)
      .send(entry.data);
  });
}
