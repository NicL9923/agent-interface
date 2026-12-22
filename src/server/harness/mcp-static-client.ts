/** Rules for a custom MCP server added with an OAuth client that was created in advance. */
import { InvalidInput } from "../../shared/errors.js";
import type { CustomMcpInput } from "../../shared/integrations.js";
import { httpError } from "../http-error.js";

export type StaticOAuthClient = { clientId: string; clientSecret?: string };

export function staticOAuthClient(
  mcp: CustomMcpInput,
  canManageHousehold: boolean | undefined,
): StaticOAuthClient | undefined {
  const clientId = mcp.clientId?.trim();
  const clientSecret = mcp.clientSecret?.trim();
  if (!clientId && !clientSecret) return undefined;
  if (canManageHousehold !== true)
    throw httpError(403, "Only a household administrator can add a client ID and secret.");
  if (mcp.auth !== "oauth")
    throw new InvalidInput("A client ID and secret are only used with OAuth sign-in.");
  if (!clientId) throw new InvalidInput("Enter the client ID that goes with that secret.");
  return { clientId, ...(clientSecret ? { clientSecret } : {}) };
}
