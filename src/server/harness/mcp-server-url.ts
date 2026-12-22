/** Which addresses a custom MCP server may have. Everything that saves or opens one asks here. */
import { InvalidInput } from "../../shared/errors.js";
import { GOOGLE_PERSONAL_MCP_HOSTS } from "../google/services.js";
import { normalizeHost, validateHttpEndpointUrl } from "../net/safe-http.js";

export const GOOGLE_PERSONAL_MCP_REFUSAL = "Use Connect Google for Gmail and Google Calendar.";

/** A custom connection can be shared and can write. A member's mail and calendar can do neither. */
export function isGooglePersonalMcpUrl(url: string): boolean {
  try {
    return GOOGLE_PERSONAL_MCP_HOSTS.includes(normalizeHost(new URL(url).hostname));
  } catch {
    return false;
  }
}

/** The canonical address of a custom MCP server, or why it cannot be one. */
export function validateMcpServerUrl(
  raw: string,
  options: { requireHttpsUnlessLoopback: boolean },
): string {
  const url = validateHttpEndpointUrl(raw, "MCP server URL", { ...options, allowPrivate: true });
  if (isGooglePersonalMcpUrl(url)) throw new InvalidInput(GOOGLE_PERSONAL_MCP_REFUSAL);
  return url;
}
