/**
 * The only way the server starts a child process (lint refuses `node:child_process` elsewhere). The
 * functions are Node's, except that the environment is required and must come from `childEnv`, so no
 * child can inherit the server's environment by default or by accident.
 */
import {
  execFile as nodeExecFile,
  spawn as nodeSpawn,
  spawnSync as nodeSpawnSync,
  type ChildProcess,
  type ChildProcessByStdio,
  type ChildProcessWithoutNullStreams,
  type ExecFileException,
  type ExecFileOptions,
  type SpawnOptions,
  type SpawnOptionsWithoutStdio,
  type SpawnOptionsWithStdioTuple,
  type SpawnSyncOptions,
  type SpawnSyncReturns,
  type StdioNull,
  type StdioPipe,
} from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { promisify } from "node:util";
import type { ChildEnv } from "./child-env.js";

type WithEnv<Options> = Omit<Options, "env"> & { env: ChildEnv };

export function spawn(
  command: string,
  args: readonly string[],
  options: WithEnv<SpawnOptionsWithoutStdio>,
): ChildProcessWithoutNullStreams;
export function spawn(
  command: string,
  args: readonly string[],
  options: WithEnv<SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioPipe>>,
): ChildProcessWithoutNullStreams;
export function spawn(
  command: string,
  args: readonly string[],
  options: WithEnv<SpawnOptionsWithStdioTuple<StdioNull, StdioPipe, StdioPipe>>,
): ChildProcessByStdio<null, Readable, Readable>;
export function spawn(
  command: string,
  args: readonly string[],
  options: WithEnv<SpawnOptionsWithStdioTuple<StdioNull, StdioNull, StdioPipe>>,
): ChildProcessByStdio<null, null, Readable>;
export function spawn(
  command: string,
  args: readonly string[],
  options: WithEnv<SpawnOptionsWithStdioTuple<StdioPipe, StdioPipe, StdioNull>>,
): ChildProcessByStdio<Writable, Readable, null>;
export function spawn(
  command: string,
  args: readonly string[],
  options: WithEnv<SpawnOptions>,
): ChildProcess;
export function spawn(
  command: string,
  args: readonly string[],
  { env, ...options }: WithEnv<SpawnOptions>,
): ChildProcess {
  return nodeSpawn(command, args, { ...options, env: env.variables });
}

export function spawnSync(
  command: string,
  args: readonly string[],
  { env, ...options }: WithEnv<SpawnSyncOptions>,
): SpawnSyncReturns<string | NonSharedBuffer> {
  return nodeSpawnSync(command, args, { ...options, env: env.variables });
}

export function execFile(
  command: string,
  args: readonly string[],
  { env, ...options }: WithEnv<ExecFileOptions>,
  callback: (error: ExecFileException | null, stdout: string, stderr: string) => void,
): ChildProcess {
  return nodeExecFile(
    command,
    args,
    { ...options, env: env.variables, encoding: "utf8" },
    callback,
  );
}

const run = promisify(nodeExecFile);

export function execFileAsync(
  command: string,
  args: readonly string[],
  { env, ...options }: WithEnv<ExecFileOptions>,
): Promise<{ stdout: string; stderr: string }> {
  return run(command, args, { ...options, env: env.variables, encoding: "utf8" });
}
