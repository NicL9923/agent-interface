/** What the web and native sign-in routes share. It imports neither, so they cannot form a cycle. */
import type { FastifyReply } from "fastify";
import { z } from "zod";
import type { Config } from "./config.js";
import type { User } from "../shared/types.js";

export const secureCookie = (config: Pick<Config, "production" | "origin">) =>
  config.production || new URL(config.origin).protocol === "https:";
export const localDevUser = (member: "one" | "two"): User => ({
  id: `local-${member}`,
  email: `${member}@localhost.invalid`,
  name: member === "one" ? "Local member one" : "Local member two",
});
/** Ties Google's answer to the browser that asked for it. Signing in or out there drops it. */
export const GOOGLE_FLOW_COOKIE = { name: "google_flow", path: "/google/callback" } as const;
/** Ties a tool server's answer to the browser that asked for it. Signing in or out there drops it. */
export const INTEGRATION_FLOW_COOKIE = {
  name: "integration_flow",
  path: "/integrations/mcp/callback",
} as const;
/** Drops every sign-in this browser left open with another service, since another member may be at it now. */
export function dropOpenSignIns(reply: FastifyReply) {
  for (const { name, path } of [GOOGLE_FLOW_COOKIE, INTEGRATION_FLOW_COOKIE])
    reply.clearCookie(name, { path });
}
export const authCredentialBody = z.string().min(1).max(20000);
