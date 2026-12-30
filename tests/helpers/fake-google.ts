/**
 * Google's sign-in server and its two MCP servers, as far as WildBots uses them. It answers from
 * the documented shapes; no real Google client has ever talked to it.
 */
import { createHash } from "node:crypto";

export const GOOGLE_CLIENT = {
  clientId: "1234-home.apps.googleusercontent.com",
  clientSecret: "google-client-secret-value",
};

type Grant = { sub: string; email: string; scope: string; refreshToken: string };

export function fakeGoogle() {
  const codes = new Map<string, Grant & { challenge: string }>();
  const grants = new Map<string, Grant>();
  const accessTokens = new Set<string>();
  let serial = 0;
  const state = {
    requests: [] as { url: string; authorization?: string; body: string }[],
    toolCalls: [] as { url: string; name: string; arguments: Record<string, unknown> }[],
    revoked: [] as string[],
    /** Tool results by remote name. */
    results: {} as Record<string, unknown>,
    /** Answer token requests with this OAuth error. */
    tokenError: undefined as string | undefined,
    offline: false,
    /** Runs while Google is still working out a token request. */
    onTokenRequest: undefined as (() => Promise<void>) | undefined,
    /** Leave these fields out of the next code exchange. */
    omitRefreshToken: false,
    refreshTokenExpiresIn: undefined as number | undefined,
  };

  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const issueAccess = () => {
    const token = `google-access-token-${++serial}`;
    accessTokens.add(token);
    return token;
  };

  /** What the consent screen would hand back for this authorization address. */
  function consent(
    authorizationUrl: string,
    { email, sub = `sub-${email}`, scope }: { email: string; sub?: string; scope?: string },
  ) {
    const url = new URL(authorizationUrl);
    const code = `google-code-${++serial}`;
    codes.set(code, {
      email,
      sub,
      scope: scope ?? url.searchParams.get("scope")!,
      refreshToken: `google-refresh-token-${serial}`,
      challenge: url.searchParams.get("code_challenge")!,
    });
    return { code, state: url.searchParams.get("state")! };
  }

  function token(form: URLSearchParams) {
    if (state.tokenError) return json({ error: state.tokenError }, 400);
    if (
      form.get("client_id") !== GOOGLE_CLIENT.clientId ||
      form.get("client_secret") !== GOOGLE_CLIENT.clientSecret
    )
      return json({ error: "invalid_client" }, 401);
    if (form.get("grant_type") === "refresh_token") {
      if (!grants.has(form.get("refresh_token")!)) return json({ error: "invalid_grant" }, 400);
      return json({ access_token: issueAccess(), expires_in: 3600 });
    }
    const grant = codes.get(form.get("code")!);
    codes.delete(form.get("code")!);
    const challenge = createHash("sha256").update(form.get("code_verifier")!).digest("base64url");
    if (!grant || grant.challenge !== challenge) return json({ error: "invalid_grant" }, 400);
    grants.set(grant.refreshToken, grant);
    const claims = Buffer.from(JSON.stringify({ sub: grant.sub, email: grant.email }));
    return json({
      access_token: issueAccess(),
      expires_in: 3600,
      ...(state.omitRefreshToken ? {} : { refresh_token: grant.refreshToken }),
      ...(state.refreshTokenExpiresIn
        ? { refresh_token_expires_in: state.refreshTokenExpiresIn }
        : {}),
      scope: grant.scope,
      id_token: `header.${claims.toString("base64url")}.signature`,
    });
  }

  const fetchImpl = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : input.toString();
    const headers = new Headers(init.headers);
    const body =
      init.body instanceof URLSearchParams || typeof init.body === "string"
        ? init.body.toString()
        : "";
    const authorization = headers.get("authorization");
    state.requests.push({
      url,
      ...(authorization !== null ? { authorization } : {}),
      body,
    });
    if (state.offline) throw new TypeError("fetch failed");
    if (url === "https://oauth2.googleapis.com/token") {
      await state.onTokenRequest?.();
      return token(new URLSearchParams(body));
    }
    if (url === "https://oauth2.googleapis.com/revoke") {
      const revoked = new URLSearchParams(body).get("token")!;
      state.revoked.push(revoked);
      grants.delete(revoked);
      return json({});
    }
    if (!/^https:\/\/(gmail|calendar)mcp\.googleapis\.com\/mcp\/v1self$/.test(url))
      return new Response("not found", { status: 404 });
    if (!accessTokens.has(headers.get("authorization")?.replace("Bearer ", "") ?? ""))
      return new Response("unauthorized", { status: 401 });
    const message = JSON.parse(body) as {
      id?: number;
      method: string;
      params: { name: string; arguments: Record<string, unknown> };
    };
    if (message.id === undefined) return new Response(null, { status: 202 });
    if (message.method === "tools/call") state.toolCalls.push({ url, ...message.params });
    return json({
      jsonrpc: "2.0",
      id: message.id,
      result:
        message.method === "tools/call"
          ? (state.results[message.params.name] ?? {
              content: [{ type: "text", text: `{"tool":"${message.params.name}"}` }],
            })
          : message.method === "initialize"
            ? { protocolVersion: "2025-06-18", capabilities: {} }
            : {},
    });
  }) as typeof fetch;

  return {
    state,
    fetchImpl,
    consent,
    /** Ends every access token Google issued, as happens after an hour or a password change. */
    expireAccessTokens: () => accessTokens.clear(),
    /** The member removes WildBots in their Google account. */
    removeAccess: () => {
      grants.clear();
      accessTokens.clear();
    },
  };
}
