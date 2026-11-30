import type { Socket } from "node:net";
import { Cause, Effect, Exit, Option } from "effect";
import type { FastifyInstance } from "fastify";
import { fromPromise, makeManagedScope, withTimeout, type ManagedScope } from "./effect-support.js";
import { safeError } from "./logging.js";

export const SHUTDOWN_GRACE_MS = 25000;
// Leave cleanup time after forcing connections closed, before the process watchdog exits.
export const SHUTDOWN_EXIT_MS = SHUTDOWN_GRACE_MS + 5000;

/** Stop reusing finished responses, then force any remaining connections after the grace period. */
export function installShutdown(app: FastifyInstance) {
  const sockets = new Set<Socket>();
  let draining = false;
  let deadlineScope: ManagedScope | undefined;
  app.server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  const clearDeadline = () => {
    const scope = deadlineScope;
    deadlineScope = undefined;
    return scope ? scope.close() : Promise.resolve();
  };
  app.server.once("close", () => {
    void clearDeadline();
  });
  app.addHook("onClose", async () => {
    await clearDeadline();
  });
  app.addHook("preClose", async () => {
    draining = true;
    const scope = makeManagedScope();
    deadlineScope = scope;
    scope.delay(
      SHUTDOWN_GRACE_MS,
      Effect.sync(() => {
        app.log.warn(
          { connections: sockets.size },
          "Closing connections after the shutdown grace period",
        );
        // Node's closeAllConnections skips upgraded sockets. Raw connections cover those too,
        // along with peers that never sent a request and responses that could not finish.
        for (const socket of sockets) socket.destroy();
      }),
      { unref: true },
    );
  });
  app.addHook("onSend", async (_request, reply, payload) => {
    if (draining) reply.header("Connection", "close");
    return payload;
  });
  app.addHook("onResponse", async () => {
    // A streamed response may have sent its headers before shutdown began.
    if (draining) app.server.closeIdleConnections();
  });
}

export interface ProcessShutdownLog {
  info(objOrMsg: unknown, msg?: string): void;
  error(objOrMsg: unknown, msg?: string): void;
}

/**
 * Wires `SIGINT` and `SIGTERM` to close a top-level Effect `ManagedScope` in reverse-acquisition
 * order, bounded by `SHUTDOWN_EXIT_MS` via `withTimeout`.
 */
export function installProcessShutdown(options: {
  scope: ManagedScope;
  log: ProcessShutdownLog;
  exitMs?: number;
  exit?: (code: number) => void;
}) {
  const { scope, log, exitMs = SHUTDOWN_EXIT_MS, exit = (code) => process.exit(code) } = options;
  let stopping: Promise<void> | undefined;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      log.info({ signal }, "WildBots stopping");
      stopping = Effect.runPromiseExit(
        withTimeout(
          fromPromise(() => scope.close()),
          exitMs,
          { unref: false },
        ),
      ).then((result) => {
        if (Exit.isFailure(result)) {
          log.error(
            { error: safeError(Cause.squash(result.cause)) },
            "WildBots did not stop cleanly",
          );
          exit(1);
          return;
        }
        if (Option.isNone(result.value)) {
          log.error("WildBots shutdown deadline reached");
          exit(1);
          return;
        }
        log.info("WildBots stopped");
        exit(0);
      });
    });
  }
}
