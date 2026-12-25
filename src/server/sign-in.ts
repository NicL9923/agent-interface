/** What the web and native sign-in routes share. It imports neither, so they cannot form a cycle. */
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
/** Ties a tool server's answer to the browser that asked for it. */
export const INTEGRATION_FLOW_COOKIE = {
  name: "integration_flow",
  path: "/integrations/mcp/callback",
} as const;
export const authCredentialBody = z.string().min(1).max(20000);
