import { createAntigravityDriver, type AntigravityDriverOptions } from "./antigravity-driver.js";
import { createClaudeDriver, type ClaudeDriverOptions } from "./claude-driver.js";
import { createCodexDriver, type CodexDriverOptions } from "./codex-driver.js";
import type { HarnessDriver, HarnessDriverId } from "./driver.js";
import { createGrokDriver, type GrokDriverOptions } from "./grok-driver.js";
import { createOpenCodeDriver, type OpenCodeDriverOptions } from "./opencode-driver.js";
import { createPiDriver, type PiDriverOptions } from "./pi-driver.js";

export * from "./driver.js";
export { type AntigravityDriverOptions } from "./antigravity-driver.js";
export { type ClaudeDriverOptions } from "./claude-driver.js";
export { type CodexDriverOptions } from "./codex-driver.js";
export { type GrokDriverOptions } from "./grok-driver.js";
export { type OpenCodeDriverOptions } from "./opencode-driver.js";
export { type PiDriverOptions } from "./pi-driver.js";
export {
  createHarnessRuntime,
  listOwnerPersonalBots,
  type HarnessVoiceDelegate,
} from "./runtime.js";
export * from "./session-coordinator.js";
export * from "./process-spawn.js";

export interface DefaultHarnessDriverOptions {
  /** Opt in to spawning sessions under another Unix user via `sudo -n -u <osUser>`. Default false. */
  allowUserSwitch?: boolean;
  antigravity?: AntigravityDriverOptions | false;
  codex?: CodexDriverOptions | false;
  claude?: ClaudeDriverOptions | false;
  grok?: GrokDriverOptions | false;
  opencode?: OpenCodeDriverOptions | false;
  pi?: PiDriverOptions | false;
}

/** Instantiates the enabled native harness drivers. */
export function createDefaultHarnessDrivers(
  options: DefaultHarnessDriverOptions = {},
): Partial<Record<HarnessDriverId, HarnessDriver>> {
  const shared = options.allowUserSwitch ? { allowUserSwitch: true } : {};
  const drivers: Partial<Record<HarnessDriverId, HarnessDriver>> = {};
  if (options.antigravity !== false)
    drivers.antigravity = createAntigravityDriver({ ...shared, ...options.antigravity });
  if (options.codex !== false) drivers.codex = createCodexDriver({ ...shared, ...options.codex });
  if (options.claude !== false)
    drivers["claude-code"] = createClaudeDriver({ ...shared, ...options.claude });
  if (options.grok !== false) drivers.grok = createGrokDriver({ ...shared, ...options.grok });
  if (options.pi !== false) drivers.pi = createPiDriver({ ...shared, ...options.pi });
  if (options.opencode !== false)
    drivers.opencode = createOpenCodeDriver({ ...shared, ...options.opencode });
  return drivers;
}
