import { spawnHarnessProcess } from "./process-spawn.js";

const MAX_ROUTINE_SCRIPT_BYTES = 2 * 1024 * 1024;

export interface RoutineScriptOptions {
  command: string;
  cwd: string;
  /** The assistant's effective Unix account. `undefined` runs as the server account. */
  osUser: string | undefined;
  /** Already filtered: the child never inherits the server's own environment. */
  env: Record<string, string>;
  signal: AbortSignal;
  /** Redacts a failed script's output before it becomes the run's error. */
  redact: (text: string) => string;
}

/**
 * Runs a routine's script through the harness process spawner, so it gets the same Unix account
 * and environment isolation as the assistant's own CLI. Output on stdout and stderr together is
 * capped at 2 MiB. Successful output is returned unredacted; callers redact it before storing it.
 */
export async function runRoutineScript({
  command,
  cwd,
  osUser,
  env,
  signal,
  redact,
}: RoutineScriptOptions): Promise<string> {
  signal.throwIfAborted();
  const parts = command.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) throw new Error("Routine script command is empty.");
  const { child, close } = spawnHarnessProcess(parts[0]!, parts.slice(1), { cwd, osUser, env });
  child.stdin.end();
  return new Promise<string>((resolve, reject) => {
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const settle = () => {
      if (settled) return false;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      return true;
    };
    const fail = (error: unknown) => {
      if (!settle()) return;
      void close().catch(() => undefined);
      reject(error);
    };
    const onAbort = () =>
      fail(signal.reason instanceof Error ? signal.reason : new Error("Routine script aborted."));
    const collect = (target: Buffer[]) => (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_ROUTINE_SCRIPT_BYTES) {
        fail(new Error("Routine script output exceeded 2 MiB limit."));
        return;
      }
      target.push(chunk);
    };

    signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", collect(stdout));
    child.stderr.on("data", collect(stderr));
    child.once("error", fail);
    child.once("close", (code, exitSignal) => {
      if (!settle()) return;
      const out = Buffer.concat(stdout).toString("utf8").trim();
      const err = Buffer.concat(stderr).toString("utf8").trim();
      if (code === 0 && !exitSignal) {
        resolve([out, err].filter(Boolean).join("\n\n"));
        return;
      }
      const detail = redact(err || out);
      const reason = exitSignal
        ? `Routine script terminated by signal ${exitSignal}.`
        : `Routine script exited with code ${code ?? 1}.`;
      reject(new Error(detail ? `${reason}\n${detail}` : reason));
    });
  });
}
