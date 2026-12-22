export type IntegrationScope = "bot" | "owner" | "household";
export type IntegrationStatus =
  | "connected"
  | "configured"
  | "not_connected"
  | "expired"
  | "missing_permission"
  | "unavailable"
  | "unsupported";
export type IntegrationCategory =
  | "productivity"
  | "development"
  | "files"
  | "home"
  | "devices"
  | "providers"
  | "messaging"
  | "custom";
export interface IntegrationField {
  key: string;
  label: string;
  kind: "text" | "secret" | "url";
  required: boolean;
  defaultValue?: string;
  options?: { value: string; label: string }[];
}
export interface IntegrationConnection {
  id: string;
  name: string;
  category: IntegrationCategory;
  owner: string;
  profile: string;
  /** Where the connection credentials are stored (`bot`, `owner`, or `household`). */
  scope?: IntegrationScope;
  /** Next configured credential for this profile if the current stored key is removed. */
  fallback?: "owner" | "household" | "host_env";
  /** Authentication mode for custom MCP servers. */
  auth?: "none" | "bearer" | "oauth";
  account?: string;
  status: IntegrationStatus;
  detail: string;
  checkedAt?: string;
  /** How the assistant actually reaches this service, when the server reports it. */
  uses?: string;
  permissions: { id: string; name: string; granted: boolean | null }[];
  actions: { connect: boolean; check: boolean; disconnect: boolean };
  setup: IntegrationField[];
  capabilities: string[];
  botIds: string[];
}
export interface IntegrationCatalog {
  profile: string;
  canManage: boolean;
  /** Whether the viewer can modify household-scoped integrations (admin only). */
  canManageHousehold?: boolean;
  connections: IntegrationConnection[];
}
export interface IntegrationFlow {
  kind: "redirect" | "device_code" | "instructions" | "connected";
  status: "pending" | "approved" | "error" | "cancelled" | "expired";
  flowId?: string;
  url?: string;
  userCode?: string;
  message: string;
  expiresAt?: string;
  /** The catalog ID this sign-in connects, when the server reports it. */
  connectionId?: string;
  /** Manual callback is used only for an existing installed Google OAuth client. */
  callbackInput?: boolean;
}
export interface CustomMcpInput {
  name: string;
  url: string;
  auth: "none" | "bearer" | "oauth";
  token?: string;
  scope?: IntegrationScope;
  oauthScopes?: string;
  /** For a server with no dynamic registration. Household administrators only; never returned. */
  clientId?: string;
  clientSecret?: string;
}
export type IntegrationOperation =
  | "list"
  | "check"
  | "connect"
  | "disconnect"
  | "flow"
  | "cancel"
  | "callback"
  | "add_mcp";
export interface IntegrationRequest {
  operation: IntegrationOperation;
  profile: string;
  id?: string;
  flowId?: string;
  fields?: Record<string, string>;
  mcp?: CustomMcpInput;
  scope?: IntegrationScope;
  /** Whether the acting user may modify household-scoped integrations (admin only). */
  canManageHousehold: boolean;
  callbackUrl?: string;
  redirectUri?: string;
  /** Forces fresh connection checks instead of reusing recently cached check results. */
  refresh?: boolean;
}
