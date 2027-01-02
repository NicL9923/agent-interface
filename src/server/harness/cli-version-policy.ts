import { compareVersions } from "./cli-probe.js";
import type { NativeHarnessKind } from "../../shared/harness.js";

export function unsupportedCliVersion(harness: NativeHarnessKind, version: string | undefined) {
  if (version && /^v?2\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) {
    if (harness === "opencode" && compareVersions(version, "2.0.18") < 0)
      return "Install OpenCode 2.x starting at 2.0.18.";
    return;
  }
  if (harness === "grok") return "Install Grok 2.x from the unified release channel.";
  if (harness === "opencode") return "Install OpenCode 2.x from @opencode/cli.";
  return undefined;
}
