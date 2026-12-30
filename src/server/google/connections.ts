/**
 * Each household member's own Google sign-in. The household's client is one encrypted household
 * secret and each member's tokens are encrypted secrets in that member's own vault. Both sit under
 * `provider_key:google:`, which no assistant can read and every transcript redacts. Assistants never hold a
 * token: WildBots calls Google for them.
 */
import { createHash, randomBytes } from "node:crypto";
import { Conflict, InvalidInput } from "../../shared/errors.js";
import {
  GOOGLE_SERVICES,
  type GoogleService,
  type GoogleServiceConnection,
} from "../../shared/google.js";
import { McpHttpError, McpRpcError, openMcpSession } from "../harness/mcp-client.js";
import { createSafeOutboundFetch } from "../net/safe-http.js";
import type { SecretScope } from "../store-secrets.js";
import type { Store } from "../store.js";
import { GOOGLE_SERVICE_SPECS } from "./services.js";

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REVOKE_URL = "https://oauth2.googleapis.com/revoke";
export const GOOGLE_FLOW_TTL_MS = 10 * 60 * 1000;
const REFRESH_SKEW_MS = 60 * 1000;
const NATIVE_RETURN = "agentinterface://google/callback";
const ACCOUNT_PERMISSIONS = "https://myaccount.google.com/connections";
const household: SecretScope = { kind: "household", id: "" };
// Under `provider_key:` because every release hides that prefix from assistants, so rolling back
// doesn't expose these. Provider account IDs are `acct_…`, so the names can't collide.
const CLIENT_SECRET_NAME = "provider_key:google:client";
const secretName = (service: GoogleService) => `provider_key:google:${service}`;
const sha256 = (value: string) => createHash("sha256").update(value).digest("base64url");
const random = () => randomBytes(32).toString("base64url");
const SIGNED_OUT =
  "You signed out of WildBots, or that sign-in ended, so nothing was connected. Sign in and connect again.";

/** The WildBots sign-in that asked. A Google sign-in it started lasts no longer than it does. */
export interface StartingSignIn {
  /** The session's hash. */
  session: string;
  live: () => boolean;
}

interface StoredClient {
  clientId: string;
  clientSecret: string;
}

interface StoredConnection {
  /** The client these tokens were issued to. Another client cannot use them. */
  clientId: string;
  /** Google's stable ID for the account, to know when two connections share one. */
  subject: string;
  account: string;
  connectedAt: string;
  accessToken?: string;
  refreshToken?: string;
  expiresAt?: number;
  /** When Google said the sign-in itself ends, as it does for an app left in Testing. */
  refreshExpiresAt?: number;
  /** Why it stopped working. Set means someone has to connect again. */
  reconnect?: string;
}

type SecretStore = Pick<Store, "secrets">;

function readSecret<T>(store: SecretStore, scope: SecretScope, name: string): T | undefined {
  const row = store.secrets.listScopeSecrets(scope, name).find((entry) => entry.name === name);
  return row ? (JSON.parse(row.value) as T) : undefined;
}

const owner = (userId: string): SecretScope => ({ kind: "owner", id: userId });
const readClient = (store: SecretStore) =>
  readSecret<StoredClient>(store, household, CLIENT_SECRET_NAME);

function readConnection(store: SecretStore, userId: string, service: GoogleService) {
  const client = readClient(store);
  if (!client) return undefined;
  const saved = readSecret<StoredConnection>(store, owner(userId), secretName(service));
  return saved?.clientId === client.clientId ? saved : undefined;
}

/** The services this member has connected, including any that now need reconnecting. */
export function googleServicesFor(store: SecretStore, userId: string): GoogleService[] {
  return GOOGLE_SERVICES.filter((service) => readConnection(store, userId, service));
}

type TokenReply = Record<string, unknown> & { error?: string };

interface PendingFlow {
  id: string;
  userId: string;
  signIn: StartingSignIn;
  service: GoogleService;
  clientId: string;
  redirectUri: string;
  verifier: string;
  expiresAt: number;
  /** The web binds the answer to the browser that started; the app to the device that returns. */
  binding: { kind: "browser"; cookieHash: string } | { kind: "app"; code?: string; key?: string };
}

export type GoogleCallbackResult =
  | { kind: "page"; ok: boolean; message: string }
  | { kind: "redirect"; url: string };

export function createGoogleConnections(
  store: Store,
  { fetchImpl, nowMs = () => Date.now() }: { fetchImpl?: typeof fetch; nowMs?: () => number } = {},
) {
  const fetch = createSafeOutboundFetch(fetchImpl);
  /** By `state`. Each is answered once, so it is removed as soon as it is used. */
  const flows = new Map<string, PendingFlow>();
  const refreshing = new Map<string, Promise<string>>();

  const save = (userId: string, service: GoogleService, connection: StoredConnection) =>
    store.secrets.setSecret(
      owner(userId),
      secretName(service),
      JSON.stringify(connection),
      "google",
    );
  const remove = (userId: string, service: GoogleService) =>
    store.secrets.deleteSecret(owner(userId), secretName(service));

  async function post(url: string, form: Record<string, string>) {
    const response = await fetch(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: new URLSearchParams(form).toString(),
      },
      { label: "Google sign-in", requireHttpsUnlessLoopback: true, allowPrivate: false },
    );
    const body = (await response.json().catch(() => ({}))) as TokenReply;
    return { ok: response.ok, body };
  }

  /**
   * Takes WildBots out of the Google account. Google ends every permission the account gave this
   * client at once, so it is asked only when no other saved connection uses the same account.
   * Returns false when Google could not be told.
   */
  async function revoke(subject: string, token: string | undefined): Promise<boolean> {
    const shared = store.accounts
      .users()
      .some((user) =>
        GOOGLE_SERVICES.some(
          (service) => readConnection(store, user.id, service)?.subject === subject,
        ),
      );
    if (shared || !token) return true;
    return post(REVOKE_URL, { token }).then(
      ({ ok }) => ok,
      () => false,
    );
  }

  async function forget(userId: string, service: GoogleService): Promise<boolean> {
    for (const [state, flow] of flows)
      if (flow.userId === userId && flow.service === service) flows.delete(state);
    const saved = readSecret<StoredConnection>(store, owner(userId), secretName(service));
    if (!saved) return true;
    remove(userId, service);
    return revoke(saved.subject, saved.refreshToken ?? saved.accessToken);
  }

  async function forgetEveryone() {
    for (const user of store.accounts.users())
      for (const service of GOOGLE_SERVICES) await forget(user.id, service);
    flows.clear();
  }

  async function saveClient(input: StoredClient, userId: string) {
    const clientId = input.clientId.trim();
    const clientSecret = input.clientSecret.trim();
    if (!clientId.endsWith(".apps.googleusercontent.com"))
      throw new InvalidInput(
        "That isn't a Google client ID. It ends in .apps.googleusercontent.com.",
      );
    if (!clientSecret || clientSecret === clientId)
      throw new InvalidInput("Enter the client secret Google showed beside the client ID.");
    // Another client's tokens are useless, so sign those out while the old client is still saved.
    if (readClient(store) && readClient(store)!.clientId !== clientId) await forgetEveryone();
    store.secrets.setSecret(
      household,
      CLIENT_SECRET_NAME,
      JSON.stringify({ clientId, clientSecret }),
      userId,
    );
  }

  async function removeClient() {
    await forgetEveryone();
    store.secrets.deleteSecret(household, CLIENT_SECRET_NAME);
  }

  const reconnectMessage = (service: GoogleService, reason: string) =>
    `${GOOGLE_SERVICE_SPECS[service].name} needs reconnecting. ${reason} The person who connected it can do that in Integrations, under Connect Google.`;

  /** A usable access token, refreshed when it is about to expire. Throws what to tell the person. */
  async function accessToken(
    userId: string,
    service: GoogleService,
    { force = false } = {},
  ): Promise<string> {
    const saved = readConnection(store, userId, service);
    const client = readClient(store);
    if (!saved || !client)
      throw new Conflict(`${GOOGLE_SERVICE_SPECS[service].name} is not connected.`);
    if (saved.reconnect || !saved.refreshToken)
      throw new Conflict(reconnectMessage(service, saved.reconnect ?? "Google signed it out."));
    if (!force && saved.accessToken && (saved.expiresAt ?? 0) > nowMs() + REFRESH_SKEW_MS)
      return saved.accessToken;
    const key = `${userId}:${service}:${saved.connectedAt}`;
    const running = refreshing.get(key);
    if (running) return running;
    const run = refresh(userId, service, saved, client).finally(() => refreshing.delete(key));
    refreshing.set(key, run);
    return run;
  }

  async function refresh(
    userId: string,
    service: GoogleService,
    saved: StoredConnection,
    client: StoredClient,
  ): Promise<string> {
    const unreachable = new Conflict("Google couldn't be reached. Try again shortly.");
    const { ok, body } = await post(TOKEN_URL, {
      grant_type: "refresh_token",
      refresh_token: saved.refreshToken!,
      client_id: client.clientId,
      client_secret: client.clientSecret,
    }).catch(() => {
      throw unreachable;
    });
    // Someone may have disconnected or reconnected while Google was answering.
    const current = readConnection(store, userId, service);
    if (current?.connectedAt !== saved.connectedAt)
      throw new Conflict("That Google connection just changed. Try again.");
    if (ok && typeof body.access_token === "string") {
      save(userId, service, {
        ...current,
        accessToken: body.access_token,
        expiresAt: nowMs() + Number(body.expires_in ?? 3600) * 1000,
        ...(typeof body.refresh_token === "string" ? { refreshToken: body.refresh_token } : {}),
      });
      return body.access_token;
    }
    if (body.error === "invalid_grant") {
      const reason =
        "Google signed it out: access was removed, the password changed, or the sign-in ran out. If this happens every week, the household's Google app is still in Testing.";
      const { accessToken: _access, refreshToken: _refresh, expiresAt: _at, ...rest } = current;
      save(userId, service, { ...rest, reconnect: reason });
      throw new Conflict(reconnectMessage(service, reason));
    }
    if (body.error === "invalid_client" || body.error === "unauthorized_client")
      throw new Conflict(
        "Google refused the household's client ID or secret. Ask a household administrator to check them in Integrations, under Connect Google.",
      );
    throw unreachable;
  }

  /** Forwards one read to Google's MCP server as this member. The caller chose the tool. */
  async function callTool(
    userId: string,
    service: GoogleService,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const spec = GOOGLE_SERVICE_SPECS[service];
    const call = async (token: string) => {
      signal?.throwIfAborted();
      const session = await openMcpSession(spec.url, { Authorization: `Bearer ${token}` }, fetch, {
        timeoutMs: 30_000,
        allowPrivate: false,
        ...(signal !== undefined ? { signal } : {}),
      });
      signal?.throwIfAborted();
      return session.request("tools/call", { name: tool, arguments: args }, signal);
    };
    try {
      signal?.throwIfAborted();
      return await call(await accessToken(userId, service)).catch(async (error) => {
        if (signal?.aborted) throw error;
        if (!(error instanceof McpHttpError) || error.status !== 401) throw error;
        signal?.throwIfAborted();
        const refreshed = await accessToken(userId, service, { force: true });
        signal?.throwIfAborted();
        return call(refreshed);
      });
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof Conflict) throw error;
      if (error instanceof McpRpcError)
        throw new Conflict("Google couldn't answer that. Check the ID or search, then try again.");
      if (error instanceof McpHttpError)
        throw new Conflict(
          `Google refused the request (HTTP ${error.status}). Check that the ${spec.name} services are turned on in the household's Google project, or reconnect ${spec.name}.`,
        );
      throw new Conflict("Google couldn't be reached. Try again shortly.");
    }
  }

  function connection(userId: string, service: GoogleService): GoogleServiceConnection {
    const spec = GOOGLE_SERVICE_SPECS[service];
    const base = { service, name: spec.name, access: spec.access };
    const saved = readConnection(store, userId, service);
    if (!saved) return { ...base, status: "not_connected" };
    if (saved.reconnect || !saved.refreshToken)
      return {
        ...base,
        status: "reconnect",
        account: saved.account,
        detail: saved.reconnect ?? "Google signed it out.",
      };
    const days = saved.refreshExpiresAt
      ? Math.max(0, Math.ceil((saved.refreshExpiresAt - nowMs()) / 86_400_000))
      : undefined;
    return {
      ...base,
      status: "connected",
      account: saved.account,
      ...(days === undefined
        ? {}
        : {
            detail: `Google will sign this out in ${days} ${days === 1 ? "day" : "days"}. A household administrator can stop that by publishing the Google app.`,
          }),
    };
  }

  /** Where each of this member's services stands, after asking Google about any that are due. */
  async function connections(userId: string, { force = false } = {}) {
    await Promise.all(
      googleServicesFor(store, userId).map((service) =>
        accessToken(userId, service, { force }).catch(() => {}),
      ),
    );
    return GOOGLE_SERVICES.map((service) => connection(userId, service));
  }

  function pruneFlows() {
    for (const [state, flow] of flows) if (flow.expiresAt <= nowMs()) flows.delete(state);
  }

  /** The Google address to open. `cookie` is set in a web browser to tie the answer to it. */
  function start(
    userId: string,
    service: GoogleService,
    { redirectUri, app, signIn }: { redirectUri: string; app: boolean; signIn: StartingSignIn },
  ): { url: string; cookie?: string } {
    const client = readClient(store);
    if (!client) throw new Conflict("A household administrator has not set up Google yet.");
    pruneFlows();
    for (const [state, flow] of flows)
      if (flow.userId === userId && flow.service === service) flows.delete(state);
    const state = random();
    const verifier = random();
    const cookie = app ? undefined : random();
    flows.set(state, {
      id: random(),
      userId,
      signIn,
      service,
      clientId: client.clientId,
      redirectUri,
      verifier,
      expiresAt: nowMs() + GOOGLE_FLOW_TTL_MS,
      binding: cookie ? { kind: "browser", cookieHash: sha256(cookie) } : { kind: "app" },
    });
    const url = new URL(AUTHORIZE_URL);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: client.clientId,
      redirect_uri: redirectUri,
      scope: ["openid", "email", ...GOOGLE_SERVICE_SPECS[service].scopes].join(" "),
      state,
      code_challenge: sha256(verifier),
      code_challenge_method: "S256",
      // Without these Google gives an hour of access and no way to renew it.
      access_type: "offline",
      // Shared devices stay signed in to other people's accounts, so always ask which one.
      prompt: "consent select_account",
    }).toString();
    return { url: url.toString(), ...(cookie ? { cookie } : {}) };
  }

  /** Swaps Google's code for tokens and saves them. Returns the connected account. */
  async function exchange(flow: PendingFlow, code: string): Promise<string> {
    const spec = GOOGLE_SERVICE_SPECS[flow.service];
    const client = readClient(store);
    if (client?.clientId !== flow.clientId)
      throw new Conflict("The household's Google setup changed. Connect again.");
    const { ok, body } = await post(TOKEN_URL, {
      grant_type: "authorization_code",
      code,
      redirect_uri: flow.redirectUri,
      client_id: client.clientId,
      client_secret: client.clientSecret,
      code_verifier: flow.verifier,
    }).catch(() => {
      throw new Conflict("Google couldn't be reached. Connect again.");
    });
    if (!ok || typeof body.access_token !== "string")
      throw new Conflict(
        "Google didn't finish the sign-in. A household administrator should check the client ID, secret and redirect address.",
      );
    let claims: { sub?: unknown; email?: unknown } = {};
    try {
      // Read straight from Google over TLS, so its signature needs no separate check.
      claims = JSON.parse(
        Buffer.from(String(body.id_token).split(".")[1] ?? "", "base64url").toString("utf8"),
      ) as typeof claims;
    } catch {
      /* Refused below. */
    }
    const refreshToken = typeof body.refresh_token === "string" ? body.refresh_token : undefined;
    const granted = typeof body.scope === "string" ? body.scope.split(" ") : [];
    const email = typeof claims.email === "string" ? claims.email : "";
    const subject = typeof claims.sub === "string" ? claims.sub : "";
    const refusal = !flow.signIn.live()
      ? SIGNED_OUT
      : !email || !subject
        ? "Google didn't say which account this is. Connect again."
        : store.accounts
              .users()
              .some(
                (user) =>
                  user.id !== flow.userId && user.email.toLowerCase() === email.toLowerCase(),
              )
          ? `${email} belongs to someone else in this household. Each person connects their own Google account.`
          : !spec.scopes.every((scope) => granted.includes(scope))
            ? `Google didn't give permission to read ${spec.name}. Connect again and leave every box ticked.`
            : !refreshToken
              ? "Google didn't give lasting access. Connect again."
              : undefined;
    if (refusal) {
      if (subject) await revoke(subject, refreshToken ?? body.access_token);
      throw new Conflict(refusal);
    }
    const previous = readConnection(store, flow.userId, flow.service);
    save(flow.userId, flow.service, {
      clientId: client.clientId,
      subject,
      account: email,
      connectedAt: new Date(nowMs()).toISOString(),
      accessToken: body.access_token,
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      expiresAt: nowMs() + Number(body.expires_in ?? 3600) * 1000,
      ...(typeof body.refresh_token_expires_in === "number"
        ? { refreshExpiresAt: nowMs() + body.refresh_token_expires_in * 1000 }
        : {}),
    });
    if (previous && previous.subject !== subject) {
      await revoke(previous.subject, previous.refreshToken ?? previous.accessToken);
    }
    return email;
  }

  /** Google's answer arriving in a browser, which proves nothing on its own. */
  async function handleCallback(
    query: { state: string; code?: string; error?: string },
    cookie: string | undefined,
  ): Promise<GoogleCallbackResult> {
    pruneFlows();
    const flow = flows.get(query.state);
    const stale = {
      kind: "page" as const,
      ok: false,
      message: "This sign-in link expired or was already used. Start again in WildBots.",
    };
    if (!flow) return stale;
    const refused =
      query.error || !query.code ? "You didn't give access, so nothing was connected." : undefined;
    const signedOut = () => {
      flows.delete(query.state);
      return { kind: "page" as const, ok: false, message: SIGNED_OUT };
    };
    if (flow.binding.kind === "app") {
      if (flow.binding.key) return stale;
      if (!flow.signIn.live()) return signedOut();
      const url = new URL(NATIVE_RETURN);
      if (refused) {
        flows.delete(query.state);
        url.searchParams.set("error", "access_denied");
      } else {
        const key = random();
        flow.binding = {
          kind: "app",
          ...(query.code !== undefined ? { code: query.code } : {}),
          key: sha256(key),
        };
        url.searchParams.set("flow", flow.id);
        url.searchParams.set("key", key);
      }
      return { kind: "redirect", url: url.toString() };
    }
    if (!cookie || sha256(cookie) !== flow.binding.cookieHash)
      return {
        kind: "page",
        ok: false,
        message:
          "This sign-in was started in another browser. Open WildBots in this one and start again.",
      };
    if (!flow.signIn.live()) return signedOut();
    flows.delete(query.state);
    if (refused) return { kind: "page", ok: false, message: refused };
    try {
      const email = await exchange(flow, query.code!);
      // Named, because whoever finishes the consent screen may not be who started it.
      const member = store.accounts.getUser(flow.userId)!;
      return {
        kind: "page",
        ok: true,
        message: `${GOOGLE_SERVICE_SPECS[flow.service].name} is connected as ${email} for ${member.name} (${member.email}). Only ${member.name}'s personal assistants can read it.`,
      };
    } catch (error) {
      if (!(error instanceof Conflict)) throw error;
      return { kind: "page", ok: false, message: error.message };
    }
  }

  /** The signed-in app finishing what its own sign-in window brought back. */
  async function finish(
    userId: string,
    session: string,
    flowId: string,
    key: string,
  ): Promise<string> {
    pruneFlows();
    const entry = [...flows].find(([, flow]) => flow.id === flowId);
    const flow = entry?.[1];
    if (
      !flow ||
      flow.userId !== userId ||
      flow.signIn.session !== session ||
      !flow.signIn.live() ||
      flow.binding.kind !== "app" ||
      !flow.binding.code ||
      flow.binding.key !== sha256(key)
    )
      throw new Conflict("This sign-in expired. Connect again.");
    flows.delete(entry[0]);
    const email = await exchange(flow, flow.binding.code);
    return `${GOOGLE_SERVICE_SPECS[flow.service].name} is connected as ${email}.`;
  }

  async function disconnect(userId: string, service: GoogleService): Promise<string> {
    const told = await forget(userId, service);
    const name = GOOGLE_SERVICE_SPECS[service].name;
    return told
      ? `${name} is disconnected.`
      : `${name} is removed from WildBots, but Google couldn't be told. You can remove access at ${ACCOUNT_PERMISSIONS}.`;
  }

  return {
    clientId: () => readClient(store)?.clientId,
    connected: (userId: string) => googleServicesFor(store, userId),
    saveClient,
    removeClient,
    connections,
    start,
    handleCallback,
    finish,
    disconnect,
    callTool,
  };
}

export type GoogleConnections = ReturnType<typeof createGoogleConnections>;
