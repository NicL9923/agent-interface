# Integrations

Settings > **Integrations** manages per-assistant API keys and custom HTTP MCP
servers through `/api/integrations*` on both web and iOS. Added MCP servers are
enabled and attached automatically to that assistant's harness sessions.

Each assistant owns its own connections. Connecting a service or API key for one
assistant does not grant another assistant access. Household members share
access to shared assistants; marking an assistant personal hides it from other
members in WildBots. Any household member can manage `bot`- and `owner`-scoped
integrations and custom MCP servers on their own personal assistants; `household`
scope and shared assistants require an integration administrator. Stored
credentials are encrypted at rest in SQLite and are never returned in catalog
responses. Disconnecting removes this assistant's local connection; it does not
revoke an account-wide grant at the vendor.

## Available connections

| Connection                   | Setup and use                                                                                                                                                                                                  |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider & search API keys   | Per-assistant encrypted API keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `XAI_API_KEY`, `OPENROUTER_API_KEY`, `GEMINI_API_KEY`, `GITHUB_TOKEN`) injected into the assistant's harness sessions.                |
| Custom HTTP MCP              | Add an HTTPS MCP server with `none`, encrypted `bearer`, or `oauth` authentication. WildBots attaches enabled servers to the assistant's harness sessions. Local command installation is not exposed.          |
| GitHub                       | Use the official remote MCP server with a repository-scoped personal access token (`https://api.githubcopilot.com/mcp/`).                                                                                      |
| Supabase                     | Connect the official remote MCP service (`https://mcp.supabase.com/mcp`). Prefer a selected project and read-only access for monitoring.                                                                       |
| Cloudflare                   | Connect an official remote MCP service (`https://observability.mcp.cloudflare.com/mcp` or `https://mcp.cloudflare.com/mcp`).                                                                                   |
| Home Assistant               | Connect the home's configured HTTPS `/api/mcp` endpoint using a long-lived access token.                                                                                                                       |
| T3 Code                      | Add T3 Code's `/mcp` endpoint as a Custom MCP server. T3 Code asks its owner to approve the client with read-only access or a runtime-mode ceiling. See [T3 Code](#t3-code).                                   |
| Apple Calendar and Reminders | In iOS, grant device permission, select calendars or reminder lists and a date range, preview the selection, then add it to a bot's draft. Send the draft to share it. Refresh explicitly to share newer data. |

## Google Calendar and Gmail

**Connect Google**, at the top of Integrations, lets each person connect their own Google account,
Calendar and Gmail separately. Only that person's personal assistants can read it, in their own
chats and routines. Shared assistants and group chats never get these tools, and no setting changes
that. A hand-off from a personal assistant to a shared one still asks the member to confirm the
message.

- **Signing in** ends with the WildBots session that started it.
- **Read only.** WildBots calls Google's MCP servers itself and offers only the tools listed in
  [services.ts](../src/server/google/services.ts), with read-only scopes. Send, change and delete
  tools are never passed on, and assistants never see the Google tokens.
- **Strangers' text.** Mail and invitations are marked as untrusted data. Unattended work of a
  connected member may only look at the shared computer unless
  **Let this routine sign in and make changes** is on. This is not a sandbox.
- **Reconnecting.** The card says when Google stops accepting a sign-in: access removed, password
  changed (Gmail), six months unused, or seven days while the Google app is in Testing.
- **Disconnecting** revokes the grant at Google, unless another connection here still uses the same
  Google account.

A household administrator sets this up once, following the steps in the card. It needs a public
HTTPS address or localhost, with `${APP_ORIGIN}/google/callback` as the redirect address. Publish
the Google app: unverified apps show a warning and stop at 100 users. Changing or removing the
client disconnects everyone. These two servers are refused as custom connections.

Google's documentation:
[Gmail MCP](https://developers.google.com/workspace/gmail/api/guides/configure-mcp-server),
[Calendar MCP](https://developers.google.com/workspace/calendar/api/guides/configure-mcp-server),
[OAuth for web servers](https://developers.google.com/identity/protocols/oauth2/web-server),
[refresh token expiry](https://developers.google.com/identity/protocols/oauth2#expiration) and
[unverified apps](https://support.google.com/cloud/answer/13464323).

## Apple Calendar and Reminders

Apple access is labeled **On this iPhone**. A selected snapshot is an ordinary
attachment in the assistant's conversation once sent. The server cannot continue
reading the phone when the app is closed. Denying or revoking device permission
does not delete snapshots already sent.

## Remote MCP presets

Official remote MCP endpoints:

- GitHub: `https://api.githubcopilot.com/mcp/`. Append `readonly` to limit exposed
  tools. A scoped personal access token works without a host OAuth application.
  [Official GitHub MCP documentation](https://github.com/github/github-mcp-server).
- Supabase: `https://mcp.supabase.com/mcp`. Its documented query parameters allow
  project scoping, read-only mode and selected feature groups.
  [Official Supabase configuration](https://supabase.com/docs/guides/ai-tools/mcp).
- Cloudflare: `https://observability.mcp.cloudflare.com/mcp` for observability,
  or `https://mcp.cloudflare.com/mcp` for the broader API.
  [Official Cloudflare server list](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/).
- Home Assistant: enable its MCP Server integration and use
  `https://YOUR_HOME_ASSISTANT/api/mcp` with a long-lived access token.
  [Official Home Assistant setup](https://www.home-assistant.io/integrations/mcp_server/).

Do not put tokens in URLs.

A server without OAuth dynamic client registration needs a client created in advance. A household
administrator enters its ID and secret with the custom connection, using
`${APP_ORIGIN}/integrations/mcp/callback` as the redirect address. The secret is encrypted and never
shown again.

## T3 Code

T3 Code serves MCP at `/mcp` on the machine that runs it, reachable over T3
Connect, Tailscale Serve or loopback. Add that HTTPS address as a Custom MCP
server, approve the client in T3 Code with a runtime-mode ceiling (or read-only
to let the assistant list and read threads without starting any), and turn the
server on for the assistants that should use it.

An outside client can start threads with `t3_thread_launch`, read and wait on
them, and send them messages. Tools that act as a calling T3 thread, such as
`delegate_task` and `create_threads`, refuse a client signed in from outside
T3 Code. A launched thread shows in the conversation as a card with
**Open in T3 Code**; see
[T3 Code threads](HouseholdExperience.md#t3-code-threads).
