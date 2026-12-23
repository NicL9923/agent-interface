import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { imageMimeTypeFromBytes, normalizeModelImageMime, sanitizeUsage } from "./driver.js";
import type { HarnessAttachment, HarnessEvent, HarnessMcpServerSpec } from "./driver.js";
import { AcpRpcError, acpRecord } from "./json-rpc-stdio.js";

export type AcpObject = Record<string, unknown>;

export const ACP_CANCELLED = { outcome: "cancelled" } as const;
export const ACP_PROMPT_TIMEOUT_MS = 60 * 60 * 1000;
/** How long a provider has to settle a prompt after `session/cancel` before the turn is ended for it. */
export const ACP_CANCEL_SETTLE_GRACE_MS = 1_000;

/** True when a cancelled prompt is still unsettled after the grace window. */
export async function acpCancelUnsettled(
  settled: Promise<unknown>,
  graceMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    settled.then(() => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), graceMs);
      timer.unref?.();
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * The error of a finished tool call, if it failed. A command that exited nonzero failed, even when
 * the provider calls the call "completed".
 */
export function acpToolError(
  state: AcpObject,
  raw: AcpObject | undefined,
  driverLabel: string,
): string | undefined {
  const exitCode = [raw?.exitCode, raw?.exit_code].find(
    (code): code is number => typeof code === "number" && Number.isFinite(code),
  );
  const nonZeroExit = exitCode !== undefined && exitCode !== 0;
  if (state.status !== "failed" && !nonZeroExit) return undefined;
  return (
    acpString(state.error ?? raw?.error) ??
    (nonZeroExit ? `Command exited with code ${exitCode}` : `${driverLabel} tool failed`)
  );
}

export function acpRecords(value: unknown): AcpObject[] {
  return Array.isArray(value) ? value.map(acpRecord).filter((item) => item !== undefined) : [];
}

export function acpString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function acpErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function acpFormatValue(value: unknown): string | undefined {
  if (value == null) return undefined;
  return acpString(value) ?? JSON.stringify(value);
}

export function acpTokenCount(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function acpMcpServer(server: HarnessMcpServerSpec, driverLabel: string): AcpObject {
  const pairs = (values?: Record<string, string>) =>
    Object.entries(values ?? {}).map(([name, value]) => ({ name, value }));

  if (server.transport === "http") {
    if (!server.url) throw new Error(`${driverLabel} MCP server "${server.name}" requires a URL`);
    return { type: "http", name: server.name, url: server.url, headers: pairs(server.headers) };
  }
  if (!server.command)
    throw new Error(`${driverLabel} MCP server "${server.name}" requires a command`);
  return {
    name: server.name,
    command: server.command,
    args: server.args ?? [],
    env: pairs(server.env),
  };
}

export function acpAdvertisedValues(values: unknown): AcpObject[] {
  return acpRecords(values).flatMap((option) =>
    Array.isArray(option.options) ? acpRecords(option.options) : [option],
  );
}

export function acpFindConfig(
  options: AcpObject[],
  category: string,
  ids: readonly string[],
): AcpObject | undefined {
  return options.find(
    (option) =>
      typeof option.id === "string" &&
      (option.type === undefined || option.type === "select") &&
      (option.category === category || ids.includes(option.id)),
  );
}

export function isUnsupportedAcpOption(error: unknown): boolean {
  return error instanceof AcpRpcError && (error.code === -32601 || error.code === -32602);
}

export async function acpAttachmentBlock(attachment: HarnessAttachment): Promise<AcpObject> {
  const imageMime = normalizeModelImageMime(attachment.mime);
  if (imageMime) {
    const bytes = await readFile(attachment.path);
    const sniffed = imageMimeTypeFromBytes(bytes);
    const mimeType = (sniffed ? normalizeModelImageMime(sniffed) : undefined) ?? imageMime;
    return { type: "image", mimeType, data: bytes.toString("base64") };
  }
  return {
    type: "resource_link",
    uri: pathToFileURL(attachment.path).href,
    name: attachment.name,
    mimeType: attachment.mime,
  };
}

export function acpPermissionOutcome(options: AcpObject[], fullPermissions: boolean): AcpObject {
  const kinds = fullPermissions ? ["allow_once", "allow_always"] : ["reject_once"];
  const selected = kinds
    .map((kind) =>
      options.find((option) => option.kind === kind && typeof option.optionId === "string"),
    )
    .find(Boolean);
  return {
    outcome: selected ? { outcome: "selected", optionId: selected.optionId } : ACP_CANCELLED,
  };
}

export function acpContentTexts(content: unknown): string[] {
  return acpRecords(content).flatMap((entry) => acpString(acpRecord(entry.content)?.text) ?? []);
}

export function acpUsageEvent(
  turnId: string,
  value: unknown,
): Extract<HarnessEvent, { type: "usage.reported" }> | undefined {
  const usage = acpRecord(value);
  if (!usage) return undefined;
  const counts = sanitizeUsage({
    inputTokens: acpTokenCount(usage.inputTokens),
    outputTokens: acpTokenCount(usage.outputTokens),
    contextTokens: acpTokenCount(usage.used ?? usage.contextTokens),
    contextWindow: acpTokenCount(usage.size ?? usage.contextWindow),
  });
  if (Object.keys(counts).length === 0) return undefined;
  return {
    type: "usage.reported",
    turnId,
    ...counts,
  };
}
