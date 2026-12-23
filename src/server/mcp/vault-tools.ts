import { createHmac } from "node:crypto";
import { z } from "zod";
import type { BrowserPageBridge } from "../harness/native-computer.js";
import {
  normalizeVaultOrigin,
  type CodeInputOutcome,
  type CodeInputRequest,
  type LoginInputOutcome,
} from "../harness/native-vault.js";
import { visibleScopes, type SecretRepository } from "../store-secrets.js";
import {
  ComputerLeaseError,
  sharedComputerLock,
  type ComputerLeaseLock,
} from "./computer-tools.js";
import {
  toolFailure,
  toolResult,
  type McpToolDefinition,
  type McpToolProvider,
} from "./mac-tools.js";
import { mcpInputSchema } from "./schema.js";
import type { McpBotContext } from "./wildbots-mcp.js";

const LOGIN_PREFIX = "login:";

interface StoredLogin {
  id: string;
  label: string;
  origin: string;
  identifierType: "email" | "phone" | "username";
  identifier: string;
  password?: string;
  otpSecret?: string;
  allowedOrigins?: string[];
}

const emptySchema = z.strictObject({});
const loginId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1,200}$/, "Provide a login_id from vault_list_logins.")
  .describe("A saved login's ID from vault_list_logins.");
const submit = z.boolean().optional().describe("Also submit the form. Defaults to false.");
const origin = z
  .string()
  .trim()
  .min(1)
  .max(2048)
  .describe("The site's address, such as https://example.com.");
const fillLoginSchema = z.strictObject({ login_id: loginId, submit });
const fillTotpSchema = z.strictObject({ login_id: loginId, submit });
const requestLoginSchema = z.strictObject({
  origin,
  label: z.string().trim().min(1).max(200).describe("Name for the saved login."),
  purpose: z.string().trim().min(1).max(1000).describe("Why you need it, shown to the person."),
});
const requestCodeSchema = z.strictObject({
  origin,
  site: z.string().trim().min(1).max(200).optional().describe("Site name shown to the person."),
  hint: z
    .string()
    .trim()
    .min(1)
    .max(500)
    .optional()
    .describe("Where the code arrives, such as a text message."),
  submit,
});

const vaultTool = (name: string, description: string, schema: z.ZodObject): McpToolDefinition => ({
  name,
  description,
  inputSchema: mcpInputSchema(schema, name),
});

const listDef = vaultTool(
  "vault_list_logins",
  "List saved website logins in this assistant's encrypted WildBots vault (metadata only — passwords are never returned).",
  emptySchema,
);
const fillLoginDef = vaultTool(
  "vault_login_fill",
  "Sign in on the shared browser using a saved login from this assistant's encrypted WildBots vault. Only fills when the browser's current origin matches the saved login's origin; passwords are never exposed.",
  fillLoginSchema,
);
const fillTotpDef = vaultTool(
  "vault_totp_fill",
  "Fill a current 6-digit TOTP authenticator code from a saved login directly into the shared browser when the current origin matches.",
  fillTotpSchema,
);
const requestLoginDef = vaultTool(
  "vault_request_login",
  "Ask a household member to securely save a website login into this assistant's encrypted WildBots vault. Returns only the saved login handle and username — never the password.",
  requestLoginSchema,
);
const requestCodeDef = vaultTool(
  "vault_request_code",
  "Ask a household member for a one-time verification code and fill it directly into the shared browser when the current origin matches — the code is never returned to the model.",
  requestCodeSchema,
);

/** RFC 4648 base32 decode for TOTP secrets (ignores spaces, hyphens, and case). */
function decodeBase32(input: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, "");
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of cleaned) {
    const idx = alphabet.indexOf(ch);
    if (idx < 0) throw new Error("Invalid OTP secret encoding.");
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** RFC 6238 6-digit SHA-1 TOTP code. */
export function generateTotpCode(secret: string, nowMs = Date.now()): string {
  const key = decodeBase32(secret);
  const counter = Math.floor(nowMs / 1000 / 30);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac("sha1", key).update(counterBuf).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const code =
    (((digest[offset]! & 0x7f) << 24) |
      ((digest[offset + 1]! & 0xff) << 16) |
      ((digest[offset + 2]! & 0xff) << 8) |
      (digest[offset + 3]! & 0xff)) %
    1_000_000;
  return String(code).padStart(6, "0");
}

function parseStoredLogin(name: string, raw: string): StoredLogin | undefined {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredLogin>;
    if (!parsed || typeof parsed !== "object") return undefined;
    const id =
      typeof parsed.id === "string" && parsed.id.trim()
        ? parsed.id.trim()
        : name.slice(LOGIN_PREFIX.length);
    if (
      !id ||
      typeof parsed.label !== "string" ||
      typeof parsed.origin !== "string" ||
      typeof parsed.identifier !== "string"
    )
      return undefined;
    return {
      id,
      label: parsed.label.trim(),
      origin: parsed.origin.trim(),
      identifierType:
        parsed.identifierType === "email" ||
        parsed.identifierType === "phone" ||
        parsed.identifierType === "username"
          ? parsed.identifierType
          : "username",
      identifier: parsed.identifier.trim(),
      ...(typeof parsed.password === "string" ? { password: parsed.password } : {}),
      ...(typeof parsed.otpSecret === "string" ? { otpSecret: parsed.otpSecret } : {}),
      allowedOrigins: Array.isArray(parsed.allowedOrigins)
        ? parsed.allowedOrigins.filter((item): item is string => typeof item === "string")
        : [parsed.origin.trim()],
    };
  } catch {
    return undefined;
  }
}

/**
 * WildBots MCP tools for vault-safe browser sign-in.
 * Passwords and TOTP seeds are decrypted inside the server process, verified against the active
 * page's exact origin, and injected directly via CDP — never returned to the LLM.
 */
export function createVaultMcpTools({
  secrets,
  browserBridge,
  onRequestLogin,
  onRequestCode,
  now = Date.now,
  lock = sharedComputerLock,
  assertSession,
}: {
  secrets: SecretRepository;
  /** Serializes browser input with computer actions and handoffs. */
  lock?: ComputerLeaseLock;
  /**
   * Throws when the assistant's session is no longer valid or its reply has ended. Checked again
   * once the computer is ours, since a fill may wait for it or for a person to answer.
   */
  assertSession: (ctx: McpBotContext) => void;
  browserBridge?: BrowserPageBridge;
  onRequestLogin?: (
    input: { origin: string; label: string; purpose: string; context: McpBotContext },
    signal: AbortSignal,
  ) => Promise<LoginInputOutcome>;
  onRequestCode?: (
    input: CodeInputRequest & { context: McpBotContext },
    signal: AbortSignal,
  ) => Promise<CodeInputOutcome>;
  now?: () => number;
}): McpToolProvider {
  const definitions = [
    listDef,
    ...(browserBridge ? [fillLoginDef, fillTotpDef] : []),
    ...(onRequestLogin ? [requestLoginDef] : []),
    ...(browserBridge && onRequestCode ? [requestCodeDef] : []),
  ];

  function loadLogins(
    ctx: McpBotContext,
  ): (StoredLogin & { scope: "bot" | "owner" | "household" })[] {
    const items: (StoredLogin & { scope: "bot" | "owner" | "household" })[] = [];
    const seen = new Set<string>();
    for (const scope of visibleScopes(ctx)) {
      const rows = secrets.listScopeSecrets(scope, LOGIN_PREFIX);
      for (const row of rows) {
        const parsed = parseStoredLogin(row.name, row.value);
        if (parsed && !seen.has(parsed.id)) {
          seen.add(parsed.id);
          items.push({ ...parsed, scope: scope.kind });
        }
      }
    }
    return items;
  }

  const originsOf = (login: { origin: string; allowedOrigins?: string[] }) => [
    ...new Set([login.origin, ...(login.allowedOrigins ?? [])]),
  ];

  return {
    listTools: () => definitions,
    async callTool(ctx, name, args, signal) {
      const effectiveSignal = signal ?? new AbortController().signal;
      try {
        if (name === "vault_list_logins") {
          const parsed = emptySchema.safeParse(args ?? {});
          if (!parsed.success)
            return toolFailure("invalid_arguments", parsed.error.issues[0].message);
          const logins = loadLogins(ctx).map((item) => ({
            id: item.id,
            label: item.label,
            origin: item.origin,
            identifier: item.identifier,
            identifierType: item.identifierType,
            hasOtp: Boolean(item.otpSecret?.trim()),
            scope: item.scope,
          }));
          return toolResult({ ok: true, value: { logins } });
        }

        if ((name === "vault_login_fill" || name === "vault_totp_fill") && ctx.mayAct !== true)
          return toolFailure(
            "not_allowed",
            "Nobody is present in this unattended run, and it is not allowed to sign in. The assistant's owner can turn on Let this routine sign in and make changes in the routine's settings.",
          );
        if (name === "vault_login_fill") {
          if (!browserBridge)
            return toolFailure("browser_unavailable", "The shared browser is not configured.");
          const parsed = fillLoginSchema.safeParse(args ?? {});
          if (!parsed.success)
            return toolFailure("invalid_arguments", parsed.error.issues[0].message);
          const login = loadLogins(ctx).find((item) => item.id === parsed.data.login_id);
          if (!login || !login.password)
            return toolFailure(
              "login_not_found",
              "Saved login not found in this assistant's vault.",
            );
          // Read the login again once the computer is ours: a fill that waited behind another
          // action must use the login as it is now, and not one deleted or changed meanwhile.
          const outcome = await lock.run(async (lease) => {
            assertSession(ctx);
            const current = loadLogins(ctx).find((item) => item.id === parsed.data.login_id);
            if (!current?.password) return undefined;
            const filled = await browserBridge.fillLoginFields(
              {
                expectedOrigins: originsOf(current),
                identifier: current.identifier,
                password: current.password,
                submit: parsed.data.submit ?? false,
                botId: ctx.botId,
              },
              lease,
            );
            return { current, filled };
          }, signal);
          if (!outcome)
            return toolFailure(
              "login_not_found",
              "Saved login not found in this assistant's vault.",
            );
          const { current, filled } = outcome;
          return toolResult({
            ok: true,
            value: {
              loginId: current.id,
              label: current.label,
              origin: filled.origin,
              filledUsername: filled.filledUsername,
              filledPassword: filled.filledPassword,
              submitted: filled.submitted,
            },
          });
        }

        if (name === "vault_totp_fill") {
          if (!browserBridge)
            return toolFailure("browser_unavailable", "The shared browser is not configured.");
          const parsed = fillTotpSchema.safeParse(args ?? {});
          if (!parsed.success)
            return toolFailure("invalid_arguments", parsed.error.issues[0].message);
          const login = loadLogins(ctx).find((item) => item.id === parsed.data.login_id);
          if (!login)
            return toolFailure(
              "login_not_found",
              "Saved login not found in this assistant's vault.",
            );
          if (!login.otpSecret?.trim())
            return toolFailure("no_otp", "This saved login does not have an authenticator secret.");
          // The login is read again and the code made only once the computer is ours, so a fill
          // that waited its turn neither uses a deleted login nor types a code that has expired.
          const outcome = await lock.run(async (lease) => {
            assertSession(ctx);
            const current = loadLogins(ctx).find((item) => item.id === parsed.data.login_id);
            if (!current) return { missing: "login_not_found" as const };
            if (!current.otpSecret?.trim()) return { missing: "no_otp" as const };
            const filled = await browserBridge.fillTotpField(
              {
                expectedOrigins: originsOf(current),
                code: generateTotpCode(current.otpSecret, now()),
                submit: parsed.data.submit ?? false,
                botId: ctx.botId,
              },
              lease,
            );
            return { current, filled };
          }, signal);
          if ("missing" in outcome)
            return outcome.missing === "no_otp"
              ? toolFailure("no_otp", "This saved login does not have an authenticator secret.")
              : toolFailure("login_not_found", "Saved login not found in this assistant's vault.");
          const { current, filled } = outcome;
          return toolResult({
            ok: true,
            value: {
              loginId: current.id,
              label: current.label,
              origin: filled.origin,
              filledCode: filled.filledCode,
              submitted: filled.submitted,
            },
          });
        }

        if (name === "vault_request_login") {
          if (!onRequestLogin)
            return toolFailure("unavailable", "Interactive login requests are not configured.");
          if (ctx.scheduled === true)
            return toolFailure(
              "no_person",
              "No person is present in this unattended run to provide a login.",
            );
          const parsed = requestLoginSchema.safeParse(args ?? {});
          if (!parsed.success)
            return toolFailure("invalid_arguments", parsed.error.issues[0].message);
          const origin = normalizeVaultOrigin(parsed.data.origin);
          const outcome = await onRequestLogin(
            {
              origin,
              label: secrets.redactForBot(ctx.botId, parsed.data.label),
              purpose: secrets.redactForBot(ctx.botId, parsed.data.purpose),
              context: ctx,
            },
            effectiveSignal,
          );
          if (outcome.status === "cancelled")
            return toolResult({ ok: true, value: { status: "cancelled" } });
          return toolResult({
            ok: true,
            value: {
              status: "saved",
              loginId: outcome.loginId,
              label: outcome.label,
              origin: outcome.origin,
              identifier: outcome.identifier,
            },
          });
        }

        if (name === "vault_request_code") {
          if (!browserBridge || !onRequestCode)
            return toolFailure("browser_unavailable", "The shared browser is not configured.");
          if (ctx.scheduled === true)
            return toolFailure(
              "no_person",
              "No person is present in this unattended run to provide a verification code.",
            );
          const parsed = requestCodeSchema.safeParse(args ?? {});
          if (!parsed.success)
            return toolFailure("invalid_arguments", parsed.error.issues[0].message);
          const origin = normalizeVaultOrigin(parsed.data.origin);
          const outcome = await onRequestCode(
            {
              origin,
              description: parsed.data.site
                ? secrets.redactForBot(ctx.botId, parsed.data.site)
                : undefined,
              hint: parsed.data.hint
                ? secrets.redactForBot(ctx.botId, parsed.data.hint)
                : undefined,
              context: ctx,
            },
            effectiveSignal,
          );
          if (outcome.status === "cancelled")
            return toolResult({ ok: true, value: { status: "cancelled" } });
          // A person may answer long after the request; the assistant could have changed since.
          const filled = await lock.run((lease) => {
            assertSession(ctx);
            return browserBridge.fillTotpField(
              {
                expectedOrigins: [origin],
                code: outcome.code,
                submit: parsed.data.submit ?? false,
                botId: ctx.botId,
              },
              lease,
            );
          }, signal);
          return toolResult({
            ok: true,
            value: {
              status: "filled",
              origin: filled.origin,
              filledCode: filled.filledCode,
              submitted: filled.submitted,
            },
          });
        }

        return toolFailure("unknown_tool", "Unknown vault tool.");
      } catch (error) {
        if (signal?.aborted) return toolFailure("cancelled", "The vault action was cancelled.");
        if (error instanceof ComputerLeaseError) return toolFailure(error.code, error.message);
        const message =
          error instanceof Error ? error.message : "The vault sign-in action could not complete.";
        return toolFailure("failed", secrets.redactForBot(ctx.botId, message));
      }
    },
  };
}
