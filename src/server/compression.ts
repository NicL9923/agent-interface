import { promisify } from "node:util";
import { gzip as gzipCallback } from "node:zlib";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isApiRequest, routePattern } from "./route-path.js";

const gzip = promisify(gzipCallback);

/** Bodies smaller than this go out as they are: gzip's header and a worker hop cost more than they save. */
export const COMPRESS_MIN_BYTES = 1024;

/**
 * Whether an Accept-Encoding header accepts gzip: named, or covered by `*`, with a nonzero quality.
 * An explicit `gzip;q=0` refuses it even when `*` would allow it.
 */
export function acceptsGzip(header: string | string[] | undefined): boolean {
  if (!header) return false;
  let gzipQuality: number | undefined, anyQuality: number | undefined;
  for (const part of [header].flat().join(",").split(",")) {
    const [name, ...params] = part.trim().toLowerCase().split(";");
    let quality = 1;
    for (const param of params) {
      const [key, value] = param.trim().split("=");
      if (key === "q") quality = Number(value);
    }
    if (!Number.isFinite(quality)) quality = 0;
    if (name === "gzip" || name === "x-gzip") gzipQuality = Math.max(gzipQuality ?? 0, quality);
    else if (name === "*") anyQuality = quality;
  }
  return (gzipQuality ?? anyQuality ?? 0) > 0;
}

/** JSON and text bodies compress well; media, archives, and event streams do not or must not. */
function compressible(contentType: string) {
  const type = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (type === "text/event-stream") return false;
  return type === "application/json" || type.endsWith("+json") || type.startsWith("text/");
}

/** The response this hook may encode, before it knows whether the client accepts gzip. */
function eligible(req: FastifyRequest, reply: FastifyReply, payload: unknown) {
  if (req.method === "HEAD" || req.headers.upgrade !== undefined) return false;
  if (reply.statusCode === 204 || reply.statusCode === 304 || reply.statusCode < 200) return false;
  if (reply.hasHeader("content-encoding")) return false;
  if (typeof payload !== "string" && !Buffer.isBuffer(payload)) return false;
  // Downloads keep their exact bytes and length, and the client files bypass the API entirely.
  if (!isApiRequest(req) || (routePattern(req) ?? "").startsWith("/api/files/")) return false;
  return compressible(String(reply.getHeader("content-type") ?? ""));
}

function addVary(reply: FastifyReply) {
  const current = reply.getHeader("vary");
  const values = [current ?? []]
    .flat()
    .flatMap((value) => String(value).split(","))
    .map((value) => value.trim())
    .filter(Boolean);
  if (values.some((value) => value === "*" || value.toLowerCase() === "accept-encoding")) return;
  reply.header("Vary", [...values, "Accept-Encoding"].join(", "));
}

/**
 * Gzips API JSON and text answers of at least `COMPRESS_MIN_BYTES` for clients that accept it. Caddy
 * already compresses for clients behind it; this covers the iOS app's direct LAN and tailnet routes,
 * which reach the server without a proxy. Event streams are hijacked and never pass through here.
 *
 * Install it after every other `onSend` hook, since it turns the body into bytes the others cannot read.
 */
export function installCompression(app: FastifyInstance) {
  app.addHook("onSend", async (req, reply, payload) => {
    if (!eligible(req, reply, payload)) return payload;
    addVary(reply);
    const body = payload as string | Buffer;
    if (Buffer.byteLength(body) < COMPRESS_MIN_BYTES) return payload;
    if (!acceptsGzip(req.headers["accept-encoding"])) return payload;
    const compressed = await gzip(body);
    reply.header("Content-Encoding", "gzip");
    // Fastify sets the length of the body it is handed; a length set earlier named the plain body.
    reply.removeHeader("content-length");
    return compressed;
  });
}
