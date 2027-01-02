import { routeParts, type ApiRoute } from "../../../src/shared/api.js";

export type ApiRouteExemption =
  | "web-only"
  | "void-action"
  | "sse-stream"
  | "binary-or-html"
  | "auth-redirect"
  | "external-provider";

export type ApiRouteContractEntry = { fixture: string } | { exempt: ApiRouteExemption };

/**
 * Exhaustive manifest of every JSON route in `ApiRoutes` (`src/shared/api.ts`).
 * Adding a new route to `ApiRoutes` fails typecheck until it is mapped to a committed iOS
 * contract fixture or explicitly exempted with an accurate reason.
 */
export const apiRouteManifest = {
  "GET /lists": { fixture: "lists" },
  "POST /lists": { fixture: "list-create" },
  "DELETE /lists/:id": { fixture: "list-delete" },
  "POST /lists/:id/restore": { fixture: "list-restore" },
  "POST /lists/:id/items": { fixture: "list-add" },
  "PATCH /lists/:id/items/:itemId": { fixture: "list-check" },
  "DELETE /lists/:id/items/:itemId": { fixture: "list-remove" },
  "POST /lists/:id/clear": { fixture: "list-clear" },
  "POST /lists/:id/items/restore": { fixture: "list-items-restore" },
  "GET /reminders": { fixture: "reminders" },
  "POST /reminders": { fixture: "reminder-create" },
  "POST /reminders/:id/snooze": { fixture: "reminder-snooze" },
  "POST /reminders/:id/done": { fixture: "reminder-done" },
  "POST /reminders/:id/cancel": { fixture: "reminder-cancel" },
  "POST /reminders/:id/restore": { fixture: "reminder-restore" },
  "GET /today": { fixture: "today" },
  "PUT /today/reviewed": { fixture: "today-reviewed" },
  "PUT /today/seen": { fixture: "today-seen" },
  "GET /search": { fixture: "search" },
  "GET /bots/:botId/history/:sessionId": { fixture: "history" },
  "GET /bots/:botId/history/:sessionId/saved": { fixture: "saved-replies" },
  "GET /saved": { fixture: "saved" },
  "POST /saved": { fixture: "saved-session" },
  "DELETE /saved/:id": { exempt: "void-action" },
  "GET /automations": { fixture: "automations" },
  "GET /usage/accounts": { fixture: "usage-accounts" },
  "PUT /usage/background-limit": { exempt: "void-action" },
  "GET /bots/:id/memory": { fixture: "memory" },
  "PUT /bots/:id/memory/:target": { exempt: "web-only" },
  "PATCH /bots/:id/memory/:target": { fixture: "memory-save" },
  "DELETE /bots/:id/memory/:target": { fixture: "memory-delete" },
  "GET /routines": { fixture: "routines" },
  "POST /routines": { fixture: "routine-create" },
  "PUT /routines/:id": { fixture: "routine-save" },
  "DELETE /routines/:id": { exempt: "void-action" },
  "PATCH /routines/:id/state": { exempt: "void-action" },
  "POST /routines/:id/stop": { fixture: "routine-stop" },
  "GET /routines/templates": { fixture: "routine-templates" },
  "POST /routines/preview": { fixture: "routine-preview" },
  "POST /routines/:id/run": { fixture: "routine-run" },
  "GET /routines/:id/runs/:requestId": { fixture: "routine-run-receipt" },
  "GET /bots/:botId/routines/:routineId/results": { fixture: "routine-results" },
  "GET /bots/:botId/routines/:routineId/results/:resultId": { fixture: "routine-output" },
  "GET /bots/:botId/routine-runs": { fixture: "routine-runs" },
  "GET /bots/:id/messages/:messageId/cards/:cardId/state": { fixture: "card-state" },
  "PUT /bots/:id/messages/:messageId/cards/:cardId/state": { fixture: "card-state-save" },
  "GET /bootstrap": { fixture: "bootstrap" },
  "POST /connection/retry": { fixture: "connection-retry" },
  "PATCH /preferences": { fixture: "preferences" },
  "PUT /preferences/models": { fixture: "preferences-models" },
  "PUT /preferences/main": { fixture: "preferences-main" },
  "PUT /preferences/check-ins": { fixture: "preferences-check-ins" },
  "PUT /preferences/morning-brief": { fixture: "preferences-morning-brief" },
  "GET /models": { fixture: "models" },
  "PATCH /provider-accounts/routing": { fixture: "provider-routing" },
  "GET /provider-accounts/updates": { fixture: "provider-updates" },
  "POST /provider-accounts/updates": { fixture: "provider-updates-start" },
  "GET /provider-accounts": { fixture: "provider-accounts" },
  "POST /provider-accounts": { exempt: "external-provider" },
  "PATCH /provider-accounts/:id": { exempt: "external-provider" },
  "DELETE /provider-accounts/:id": { exempt: "void-action" },
  "POST /provider-accounts/:id/check": { exempt: "external-provider" },
  "POST /provider-accounts/:id/sign-in": { exempt: "external-provider" },
  "POST /provider-accounts/:id/sign-out": { exempt: "external-provider" },
  "POST /provider-accounts/providers/:harness/update": { fixture: "provider-update" },
  "GET /provider-accounts/flows/:flowId": { exempt: "external-provider" },
  "DELETE /provider-accounts/flows/:flowId": { exempt: "external-provider" },
  "POST /provider-accounts/flows/:flowId/code": { exempt: "external-provider" },
  "POST /client-errors": { exempt: "void-action" },
  "GET /bots": { exempt: "web-only" },
  "POST /bots": { fixture: "bot-create" },
  "GET /bots/:id": { fixture: "bot-detail" },
  "PATCH /bots/:id": { fixture: "bot-update" },
  "DELETE /bots/:id": { exempt: "void-action" },
  "PUT /bots/:id/avatar": { fixture: "bot-avatar" },
  "PUT /bots/:id/voice": { fixture: "bot-voice" },
  "POST /bots/:id/talk/session": { fixture: "talk-session" },
  "POST /bots/:id/talk/ask": { fixture: "talk-ask" },
  "GET /bots/:id/inference": { fixture: "bot-inference" },
  "PATCH /bots/:id/inference": { fixture: "bot-inference-save" },
  "GET /bots/:id/skills": { fixture: "bot-skills" },
  "PUT /bots/:id/skills": { exempt: "void-action" },
  "GET /bots/:id/conversation": { fixture: "conversation" },
  "GET /bots/:id/tool-calls/:callId": { fixture: "tool-call" },
  "GET /bots/:id/files": { fixture: "bot-files" },
  "POST /bots/:id/messages": { fixture: "message-submit" },
  "GET /bots/:id/queue": { fixture: "queue" },
  "PATCH /bots/:id/queue/:itemId": { fixture: "queue-edit" },
  "POST /bots/:id/queue/:itemId/reorder": { fixture: "queue-reorder" },
  "POST /bots/:id/queue/:itemId/send-now": { fixture: "queue-send-now" },
  "DELETE /bots/:id/queue/:itemId": { fixture: "queue-cancel" },
  "GET /bots/:id/learning": { fixture: "learning" },
  "GET /bots/:id/learning/revisions": { fixture: "learning-revisions" },
  "PUT /bots/:id/learning/settings": { fixture: "learning-settings" },
  "POST /bots/:id/learning/proposals/:revisionId/approve": { fixture: "learning-approve" },
  "POST /bots/:id/learning/proposals/:revisionId/reject": { fixture: "learning-reject" },
  "POST /bots/:id/learning/revisions/:revisionId/undo": { fixture: "learning-undo" },
  "POST /bots/:id/steer": { fixture: "message-steer" },
  "GET /submissions/:id": { fixture: "submission" },
  "POST /bots/:id/requests/:approvalId": { exempt: "void-action" },
  "POST /bots/:id/stop": { exempt: "void-action" },
  "GET /bots/:id/draft": { fixture: "bot-draft" },
  "PUT /bots/:id/draft": { fixture: "bot-draft-save" },
  "GET /bots/:id/read-position": { exempt: "web-only" },
  "PUT /bots/:id/read-position": { fixture: "bot-read-position" },
  "PUT /bots/:id/presence": { fixture: "bot-presence" },
  "POST /bots/:id/uploads": { fixture: "bot-upload" },
  "PUT /bots/:id/uploads": { fixture: "bot-upload-chunk" },
  "POST /push/subscriptions/status": { exempt: "web-only" },
  "POST /push/subscriptions": { exempt: "web-only" },
  "PUT /devices/activity": { fixture: "device-activity" },
  "DELETE /push/subscriptions": { exempt: "web-only" },
  "POST /push/test": { exempt: "web-only" },
  "GET /native/routes": { fixture: "native-routes" },
  "GET /native/push/config": { fixture: "push-config" },
  "PUT /native/push/device": { exempt: "void-action" },
  "DELETE /native/push/device": { exempt: "void-action" },
  "GET /mac/devices": { fixture: "mac-devices" },
  "DELETE /mac/devices/:id": { exempt: "void-action" },
  "GET /native/live-activity": { fixture: "live-activity" },
  "PUT /native/live-activity": { fixture: "live-activity-register" },
  "DELETE /native/live-activity": { exempt: "void-action" },
  "PUT /native/live-activity/start": { exempt: "void-action" },
  "DELETE /native/live-activity/start": { exempt: "void-action" },
  "POST /native/push/test": { fixture: "push-test" },
  "POST /bots/:id/voice/speak": { fixture: "voice-speak" },
  "GET /computer": { fixture: "computer" },
  "POST /computer/desktop": { fixture: "computer-desktop" },
  "POST /computer/control": { fixture: "computer-control" },
  "POST /computer/terminal": { exempt: "external-provider" },
  "POST /computer/terminal/end": { exempt: "void-action" },
  "POST /bots/:id/computer-handoffs/:requestId": { fixture: "computer-handoff" },
  "GET /google": { fixture: "google" },
  "PUT /google/client": { fixture: "google-client-save" },
  "DELETE /google/client": { fixture: "google-client-remove" },
  "POST /google/:service/connect": { fixture: "google-connect" },
  "POST /google/:service/disconnect": { fixture: "google-disconnect" },
  "POST /google/finish": { fixture: "google-finish" },
  "GET /integrations": { fixture: "integrations" },
  "POST /integrations/:id/check": { fixture: "integration-check" },
  "POST /integrations/:id/connect": { fixture: "integration-connect" },
  "POST /integrations/:id/disconnect": { fixture: "integration-disconnect" },
  "POST /integrations/mcp": { fixture: "integration-mcp" },
  "GET /integrations/flows/:flowId": { fixture: "integration-flow" },
  "DELETE /integrations/flows/:flowId": { fixture: "integration-flow-cancel" },
  "POST /integrations/flows/:flowId/callback": { fixture: "integration-callback" },
  "GET /groups": { fixture: "groups" },
  "POST /groups": { fixture: "group-create" },
  "GET /groups/:roomId": { fixture: "group-state" },
  "GET /groups/:roomId/log": { fixture: "group-log" },
  "POST /groups/:roomId/messages": { fixture: "group-message" },
  "POST /groups/:roomId/stop": { fixture: "group-stop" },
  "POST /groups/:roomId/context": { fixture: "group-context" },
  "PATCH /groups/:roomId": { fixture: "group-update" },
  "DELETE /groups/:roomId": { fixture: "group-archive" },
  "GET /bots/:id/vault": { fixture: "vault" },
  "POST /bots/:id/vault/logins": { fixture: "vault-login-add" },
  "PATCH /bots/:id/vault/logins/:itemId": { fixture: "vault-login-update" },
  "DELETE /bots/:id/vault/logins/:itemId": { fixture: "vault-login-remove" },
  "POST /bots/:id/vault/secrets": { fixture: "vault-secret-add" },
  "DELETE /bots/:id/vault/secrets/:name": { fixture: "vault-secret-remove" },
  "POST /bots/:id/secure-requests/:requestId": { fixture: "vault-secure-answer" },
  "GET /tasks": { fixture: "tasks" },
  "POST /tasks": { fixture: "task-create" },
  "PATCH /tasks/:id": { fixture: "task-update" },
  "DELETE /tasks/:id": { exempt: "void-action" },
  "GET /confirmations": { fixture: "confirmations" },
  "POST /bots/:id/confirmations/:confirmationId": { fixture: "confirmation-decide" },
  "GET /deliverables": { fixture: "deliverables" },
  "GET /channels": { fixture: "channels" },
  "POST /channels": { fixture: "channel-create" },
  "GET /sessions": { fixture: "sessions" },
  "DELETE /sessions/:id": { exempt: "void-action" },
  "POST /sessions/sign-out-others": { fixture: "sessions-sign-out-others" },
} satisfies Record<ApiRoute, ApiRouteContractEntry>;

export function matchesApiRoute(requestLine: string, route: ApiRoute): boolean {
  const { method, path: routePath } = routeParts(route);
  const space = requestLine.indexOf(" ");
  if (space < 0) return false;
  const reqMethod = requestLine.slice(0, space);
  const rawPath = requestLine.slice(space + 1).split("?", 1)[0] ?? "";
  if (reqMethod !== method || !rawPath.startsWith("/api/")) return false;
  const reqSegments = rawPath.slice("/api".length).split("/");
  const routeSegments = routePath.split("/");
  if (reqSegments.length !== routeSegments.length) return false;
  return routeSegments.every(
    (segment, index) => segment.startsWith(":") || segment === reqSegments[index],
  );
}

export function parseSwiftContractCheckNames(swiftSource: string): string[] {
  const names: string[] = [];
  for (const match of swiftSource.matchAll(/^\s*"([a-z0-9-]+)"\s*:\s*check\(/gm)) {
    const name = match[1];
    if (name) names.push(name);
  }
  return names;
}

export function diffSwiftContractCoverage(fixtureNames: readonly string[], swiftSource: string) {
  const expected = new Set(fixtureNames);
  const checked = new Set(parseSwiftContractCheckNames(swiftSource));
  return {
    missing: [...expected].filter((name) => !checked.has(name)).sort(),
    stale: [...checked].filter((name) => !expected.has(name)).sort(),
  };
}
