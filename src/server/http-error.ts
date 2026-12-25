import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { ErrorCode } from "../shared/errors.js";
import { RepeatFilter, safeError } from "./logging.js";
import { errorHandlerLogged } from "./request-log.js";

export interface HttpErrorOptions {
  code?: ErrorCode;
  /** A 5xx whose fixed message tells the person what to do next. */
  expose?: boolean;
  confirmRequired?: boolean;
}
export type HttpError = Error & HttpErrorOptions & { statusCode: number };

/** An error whose status and message the error handler sends as the response. */
export function httpError(
  statusCode: number,
  message: string,
  options: HttpErrorOptions = {},
): HttpError {
  return Object.assign(new Error(message), { statusCode, ...options });
}

const TOO_LONG_FIELDS: Record<string, string> = {
  instructions: "Instructions",
  description: "The description",
  prompt: "The prompt",
  script: "The script",
  schedule: "The schedule",
};

function validationErrorMessage(error: z.ZodError): string {
  for (const issue of error.issues) {
    if (issue.code !== "too_big" || issue.origin !== "string") continue;
    const field = [...issue.path]
      .reverse()
      .find((segment): segment is string => typeof segment === "string");
    if (!field || !Object.hasOwn(TOO_LONG_FIELDS, field)) continue;
    const max = Number(issue.maximum);
    const limit = max.toLocaleString("en-US");
    return `${TOO_LONG_FIELDS[field]} must be ${limit} ${max === 1 ? "character" : "characters"} or fewer.`;
  }
  return "Invalid request";
}

/**
 * The app's error responses. Tests install this same handler, so they see production's status and body.
 * A 4xx, including a runtime's `RuntimeRefusal`, sends its own message and code. A 5xx is logged and sends the
 * generic message unless it is `expose`d.
 */
export function errorHandler(options: { production?: boolean } = {}) {
  const serverErrors = new RepeatFilter();
  return (error: FastifyError | Error, req: FastifyRequest, reply: FastifyReply) => {
    if (error instanceof z.ZodError)
      return reply.code(400).send({
        error: validationErrorMessage(error),
        details: error.issues.map((x) => ({
          path: x.path,
          message: x.message,
        })),
      });
    const err = error as Error & Partial<HttpError> & { code?: string };
    const status = err.statusCode ?? 502;
    if (status >= 500) {
      errorHandlerLogged(req);
      const route = `${req.method} ${req.routeOptions.url ?? "unmatched"}`;
      const repeats = serverErrors.hit(`${route} ${status} ${err.message}`);
      if (repeats === 0) req.log.error({ error: safeError(err), route, status }, "Request failed");
      else if (repeats !== undefined)
        req.log.error({ route, status, error: err.message, repeats }, "Request failure repeated");
    }
    // A stream can fail after a route set file headers; the error is always JSON.
    reply.removeHeader("Content-Disposition");
    reply.removeHeader("Content-Length");
    reply.type("application/json; charset=utf-8");
    return reply.code(status).send({
      error:
        err.statusCode && (err.statusCode < 500 || err.expose)
          ? err.message
          : "The operation could not be completed",
      detail: options.production ? undefined : err.message,
      code: err.code,
      confirmRequired: err.confirmRequired,
    });
  };
}
