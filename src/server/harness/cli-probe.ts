import type { ChildEnv } from "../child-env.js";
import { execFile } from "../child-process.js";
import type { HarnessProbeResult } from "./driver.js";

export const DEFAULT_CLI_PROBE_MAX_BYTES = 64 * 1024;

export type CliRunResult =
  | { kind: "exit"; code: number; stdout: string; stderr: string }
  | { kind: "missing"; error: NodeJS.ErrnoException }
  | { kind: "timeout" }
  | { kind: "error"; error: NodeJS.ErrnoException };

export function runCli(
  command: string,
  args: readonly string[],
  {
    env,
    timeoutMs,
    maxBytes = DEFAULT_CLI_PROBE_MAX_BYTES,
  }: { env: ChildEnv; timeoutMs: number; maxBytes?: number },
): Promise<CliRunResult> {
  return new Promise((resolve) => {
    execFile(
      command,
      args,
      {
        env,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        maxBuffer: maxBytes,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolve({ kind: "exit", code: 0, stdout, stderr });
          return;
        }
        const failure = error as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: string | null;
        };
        if (failure.code === "ENOENT") {
          resolve({ kind: "missing", error: failure });
          return;
        }
        if (failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          resolve({ kind: "error", error: failure });
          return;
        }
        if (failure.killed) {
          resolve({ kind: "timeout" });
          return;
        }
        if (typeof failure.code === "number") {
          resolve({ kind: "exit", code: failure.code, stdout, stderr });
          return;
        }
        resolve({ kind: "error", error: failure });
      },
    );
  });
}

/** Compares dotted numeric version strings (ignoring any pre-release or build suffix). */
export function compareVersions(left: string, right: string): number {
  const parts = (value: string) =>
    (value.replace(/^v/i, "").split(/[-+]/, 1)[0] ?? "")
      .split(".")
      .map((part) => Number.parseInt(part, 10) || 0);
  const a = parts(left);
  const b = parts(right);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

const DEFAULT_VERSION_PATTERN = /\b\d+\.\d+\.\d+(?:[-+][\w.-]+)?\b/;

function lastNonEmptyLine(text: string): string {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  return lines[lines.length - 1] ?? "";
}

export interface ProbeCliVersionOptions {
  command: string;
  args: readonly string[];
  env: ChildEnv;
  timeoutMs: number;
  maxBytes?: number;
  label: string;
  /** Which output streams to extract the version from. Defaults to `"both"`. */
  streams?: "stdout" | "both";
  /** Minimum accepted version (inclusive). */
  minimum?: string;
  unsupportedVersion?: (version: string) => string | undefined;
  /** Custom version extractor; defaults to semver pattern. */
  parseVersion?: (output: string) => string | undefined;
  /** Preserve a parsed version even when `--version` exits non-zero. */
  includeVersionOnNonZero?: boolean;
  /** Optional driver-specific messages to preserve existing user-facing text. */
  messages?: {
    missing?: string;
    timeout?: string;
    noVersion?: string;
    tooOld?: (version: string, minimum: string) => string;
    nonZero?: (code: number, stdout: string, stderr: string) => string;
    error?: (error: NodeJS.ErrnoException) => string;
  };
}

export async function probeCliVersion(
  options: ProbeCliVersionOptions,
): Promise<HarnessProbeResult> {
  const {
    command,
    args,
    env,
    timeoutMs,
    maxBytes,
    label,
    streams = "both",
    minimum,
    parseVersion = (output) => DEFAULT_VERSION_PATTERN.exec(output)?.[0],
    includeVersionOnNonZero = false,
    messages = {},
  } = options;

  const result = await runCli(command, args, {
    env,
    timeoutMs,
    ...(maxBytes !== undefined ? { maxBytes } : {}),
  });
  if (result.kind === "missing") {
    return {
      available: false,
      reason: messages.missing ?? `${label} is missing or not on PATH`,
    };
  }
  if (result.kind === "timeout") {
    return {
      available: false,
      reason: messages.timeout ?? `${label} version probe timed out`,
    };
  }
  if (result.kind === "error") {
    return {
      available: false,
      reason: messages.error ? messages.error(result.error) : result.error.message,
    };
  }

  const output = streams === "stdout" ? result.stdout : `${result.stdout}\n${result.stderr}`;
  const version = parseVersion(output);

  if (result.code !== 0) {
    const detail = lastNonEmptyLine(result.stderr) || lastNonEmptyLine(result.stdout);
    const reason = messages.nonZero
      ? messages.nonZero(result.code, result.stdout, result.stderr)
      : detail || `${label} exited with code ${result.code}`;
    return {
      available: false,
      ...(includeVersionOnNonZero && version ? { version } : {}),
      reason,
    };
  }

  if (!version) {
    return {
      available: false,
      reason: messages.noVersion ?? `${label} returned no version`,
    };
  }

  const reason = options.unsupportedVersion?.(version);
  if (reason) return { available: false, version, reason };

  if (minimum && compareVersions(version, minimum) < 0) {
    return {
      available: false,
      version,
      reason: messages.tooOld
        ? messages.tooOld(version, minimum)
        : `${label} ${version} is too old; upgrade to ${minimum} or newer.`,
    };
  }

  return { available: true, version };
}
