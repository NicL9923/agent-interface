import type { spawn } from "node:child_process";

export function runParallelChecks(options?: {
  checks?: string[];
  spawnImpl?: typeof spawn;
  now?: () => number;
  writeStdout?: (text: string) => void;
  writeStderr?: (text: string) => void;
  /** How long to wait for output a check's leftover processes still hold open. */
  outputGraceMs?: number;
}): Promise<number>;
