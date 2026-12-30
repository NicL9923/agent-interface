import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import type { FileRef, RequireCapability, Runtime } from "../shared/types.js";
import {
  formatBytes,
  MAX_UPLOAD_BYTES,
  normalizeMime,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_KINDS,
  UPLOAD_MIME_TYPES,
  validateDisplayFilename,
} from "../shared/uploads.js";
import { apiRoute } from "./api-route.js";
import { signedIn } from "./auth.js";
import { httpError } from "./http-error.js";

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
const conflict = () => httpError(409, "This upload changed. Remove it and attach the file again.");
const tooLarge = () =>
  httpError(413, `Attachments must be ${formatBytes(MAX_UPLOAD_BYTES)} or smaller.`, {
    code: "file_too_large",
  });
const integer = z
  .string()
  .regex(/^(0|[1-9]\d*)$/)
  .transform(Number);
function chunkHeaders(req: FastifyRequest) {
  const length = integer.parse(req.headers["upload-length"]);
  if (length > MAX_UPLOAD_BYTES) throw tooLarge();
  const offset = integer.parse(req.headers["upload-offset"]);
  const checksums = z.string().parse(req.headers["upload-checksums"]).split(",");
  if (
    offset >= length ||
    offset % UPLOAD_CHUNK_BYTES !== 0 ||
    checksums.length !== Math.ceil(length / UPLOAD_CHUNK_BYTES) ||
    checksums.some((hash) => !/^[a-f0-9]{64}$/.test(hash))
  )
    throw httpError(400, "Invalid upload range or checksums.");
  return { length, offset, checksums };
}

async function stage(req: FastifyRequest, path: string, limit: number) {
  try {
    let input: { name: string; mime: string; size: number; digest: string } | undefined;
    for await (const part of req.parts({
      limits: { fileSize: limit + 1, files: 1, fields: 0, parts: 1 },
    })) {
      if (part.type !== "file") throw httpError(400, "Provide one attachment.");
      const mime = normalizeMime(part.mimetype);
      const name = validateDisplayFilename(part.filename);
      if (!name.ok || !(UPLOAD_MIME_TYPES as readonly string[]).includes(mime)) {
        part.file.resume();
        throw !name.ok ? httpError(400, name.error) : httpError(415, `Use ${UPLOAD_KINDS}.`);
      }
      const hash = createHash("sha256");
      const output = createWriteStream(path, { flags: "wx", mode: 0o600 });
      part.file.on("data", (bytes: Buffer | string) => hash.update(bytes));
      await pipeline(part.file, output);
      if (part.file.truncated || output.bytesWritten > limit) throw tooLarge();
      input = { name: name.name, mime, size: output.bytesWritten, digest: hash.digest("hex") };
    }
    if (!input) throw httpError(400, "No file provided");
    return input;
  } catch (error) {
    if (
      error instanceof Error &&
      /unexpected end of multipart data|boundary not found/i.test(error.message)
    )
      throw httpError(400, "The multipart upload was incomplete.");
    throw error;
  }
}

interface Session {
  fingerprint: string;
  paths: string[];
  offset: number;
  pending?: Promise<FileRef> | undefined;
  completed?: FileRef;
  expires: number;
}
const discard = async (paths: string[]) => {
  await Promise.all(paths.map((path) => rm(path, { force: true })));
};

export function installUploadRoutes(
  app: FastifyInstance,
  runtime: Runtime,
  requireCapability: RequireCapability,
) {
  const sessions = new Map<string, Session>();
  const prune = async (now: number) => {
    const stale: string[] = [];
    for (const [key, session] of sessions) {
      if (!session.pending && session.expires <= now) {
        sessions.delete(key);
        stale.push(...session.paths);
      }
    }
    await discard(stale);
  };
  const timer = setInterval(
    () => void prune(Date.now()).catch((err) => app.log.error(err)),
    60_000,
  );
  timer.unref();
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await prune(Infinity);
  });

  async function receive(req: FastifyRequest<{ Params: { id: string } }>, chunked: boolean) {
    const botId = req.params.id;
    await requireCapability("uploads", botId);
    const lifetime = runtime.botLifetime?.(botId);
    const user = signedIn(req).id;
    const id =
      chunked || req.headers["upload-id"] !== undefined
        ? z.uuid().parse(req.headers["upload-id"]).toLowerCase()
        : undefined;
    if (
      !chunked &&
      ["upload-offset", "upload-length", "upload-checksums"].some(
        (name) => req.headers[name] !== undefined,
      )
    )
      throw httpError(400, "Send upload chunks with PUT.");
    const chunk = chunked ? chunkHeaders(req) : undefined;
    const limit = chunk ? UPLOAD_CHUNK_BYTES : MAX_UPLOAD_BYTES;
    const path = join(tmpdir(), `wildbots-upload-${randomUUID()}`);
    let keep = false;
    try {
      const input = await stage(req, path, limit);
      if (runtime.botLifetime?.(botId) !== lifetime) throw conflict();
      const { name, mime, size, digest } = input;
      if (!id) {
        const file = await runtime.upload(botId, {
          name,
          mime,
          data: { paths: [path], length: size },
        });
        return { offset: size, file };
      }
      const length = chunk?.length ?? size;
      const offset = chunk?.offset ?? 0;
      if (chunk && size !== Math.min(limit, length - offset))
        throw httpError(400, "Upload chunk has the wrong size.");
      if (chunk && chunk.checksums[offset / limit] !== digest) throw conflict();
      const key = sha256(JSON.stringify([user, botId, id]));
      const sessionKey = JSON.stringify([key, lifetime]);
      const fingerprint = sha256(
        JSON.stringify([name, mime, length, chunk?.checksums ?? [digest]]),
      );
      let session = sessions.get(sessionKey);
      if (!session) {
        if (offset) throw httpError(409, "Upload expired. Retry the attachment.");
        if (
          sessions.size >= 2048 ||
          (size < length &&
            [...sessions.values()].filter((s) => !s.pending && !s.completed).length >= 32)
        )
          throw httpError(429, "Too many uploads. Try again later.");
        session = { fingerprint, paths: [], offset: 0, expires: 0 };
        sessions.set(sessionKey, session);
      }
      if (session.fingerprint !== fingerprint || offset > session.offset) throw conflict();
      session.expires = Date.now() + 30 * 60_000;
      if (session.completed) return { offset: length, file: session.completed };
      // A retry starts with chunk zero. The matching checksums let it skip confirmed chunks.
      if (session.pending) return { offset: length, file: await session.pending };
      if (offset < session.offset) return { offset: session.offset };
      if (offset + size < length) {
        session.paths.push(path);
        session.offset += size;
        keep = true;
        return { offset: session.offset };
      }

      const data = { paths: [...session.paths, path], length, retry: { key, fingerprint } };
      try {
        session.pending = runtime.upload(botId, { name, mime, data });
        session.completed = await session.pending;
      } catch (error) {
        if (!session.paths.length) sessions.delete(sessionKey);
        throw error;
      } finally {
        session.pending = undefined;
      }
      await discard(session.paths.splice(0));
      return { offset: length, file: session.completed };
    } finally {
      if (!keep) await discard([path]);
    }
  }

  apiRoute(app, "POST /bots/:id/uploads", {}, async (req) => (await receive(req, false)).file!);
  apiRoute(app, "PUT /bots/:id/uploads", {}, async (req) => receive(req, true));
}
