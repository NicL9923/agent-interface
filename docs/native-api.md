# Native API and client contract

The iOS app connects to the self-hosted WildBots application origin (the URL scheme keeps the
original `agentinterface://` identifier). Runtime credentials, provider auth, and APNs signing
keys stay on the server; outside loopback development, HTTPS is required. The native app stores
its opaque bearer token in the Keychain.

Exact JSON route signatures and TypeScript shapes live in `src/shared/api.ts` and
`src/shared/types.ts`, with verified native decoding fixtures in
`ios/AgentInterfaceTests/Contract/*.json` (`tests/native-contract.test.ts`). Product behavior and
UI rules live in [Household experience](HouseholdExperience.md),
[Shared computer](SharedComputer.md), [Passwords and logins](PasswordsAndLogins.md),
[Integrations](Integrations.md), and [WildBots for Mac](MacLink.md).

## Sign-in contract, version 1

`GET /api/auth/config` returns `nativeAuthVersion: 1`, `googleClientId`, and `localDevAuth`.
Native clients require `nativeAuthVersion === 1` before opening sign-in.

1. Generate a cryptographically random base64url `state` (32–128 chars) and PKCE `verifier`
   (43–128 chars), kept only for the active login.
2. Open an ephemeral `ASWebAuthenticationSession` at
   `/native/sign-in?state=STATE&code_challenge=CHALLENGE&code_challenge_method=S256`
   (`CHALLENGE = base64url(SHA256(verifier))`, callback scheme `agentinterface`). The hosted page
   verifies Google ID tokens against `GOOGLE_CLIENT_ID`, verified email, `HOUSEHOLD_EMAILS`, and
   the flow nonce (never silently reusing a web session); loopback local dev offers local member
   buttons through the same handoff.
3. On completion, the browser redirects to `agentinterface://auth/callback?code=CODE&state=STATE`.
   Reject any unexpected host/path or mismatched `state`.
4. Call `POST /api/auth/native/exchange` with `{ "code", "state", "codeVerifier" }` (no cookies,
   no `Origin` header) to receive `{ "token", "expiresAt", "user" }`. Store `token` in the
   Keychain and clear pending login state.

Flows expire after 5 minutes and one-time codes after 1 minute, bound to `state`, PKCE challenge,
and an HttpOnly flow cookie. Flow, code, and session secrets are stored hashed in SQLite. Auth
pages and responses set `Cache-Control: no-store` with request logging disabled.

Sessions last 7 days. Renew in-use sessions via `POST /api/auth/native/renew` (`{}` + bearer
token) to receive `{ "expiresAt" }`, extending the same token to 7 days from now up to 90 days
after the Google sign-in (returning the unchanged expiry at the cap) so push and Live Activity
registrations remain attached. Signing in starts the session's terminal-confirmation timestamp at
the Google credential's issue time (or now for local dev).

`POST /api/auth/logout` revokes the bearer session immediately and removes its device
registrations. Await revocation before discarding credentials; offer retry or explicit local-only
clear if offline. When switching accounts while a prior token exists, send logout with the prior
token first (waiting up to 5 seconds) and isolate each sign-in's HTTP client so late responses
never mutate the new session.

`GET /api/sessions` lists the caller's signed-in browsers and apps. Ending others (`DELETE
/api/sessions/:id`, `POST /api/sessions/sign-out-others`) needs a recent confirmation, closes their
streams and removes their push registrations; the current session ends only through logout.
A browser push registration follows the sign-in that last checked it. It outlives that sign-in's
expiry and ends when it is signed out.
`X-WildBots-Device: iPhone|iPad|Mac` names the app's device.

## Authenticated operations and error codes

Native clients send `Authorization: Bearer TOKEN` with no cookies and no `Origin` header (bearer
requests carrying `Origin` are rejected; invalid bearer tokens never fall back to cookies).
Browser writes require their HttpOnly session cookie, exact `APP_ORIGIN`, and CSRF token. Every
request rechecks `HOUSEHOLD_EMAILS`.

- `401` with `code: "session_expired"`: missing, expired, replayed, or revoked session/handoff.
  Clear the Keychain token and prompt sign-in only for this code; keep the session on other 401s
  such as terminal step-up `code: "reauthentication_required"`.
- `4xx` responses carry a user-facing `error` string and optional machine `code`; `5xx` responses
  use a generic error message in production unless explicitly exposed.
- Runtime and guard codes: `400 assistant_name_invalid` (`POST /api/bots` name produces no ID),
  `404 assistant_not_found`, `404 file_not_found`, `409 request_not_pending`, concurrent `409`
  without a code on routine/avatar/delivery conflicts, and `502 file_too_large` (>100 MB on
  `GET /api/files/:id`).

File IDs are opaque and server-signed; never parse or construct them. `GET /api/files/:id` streams
decoded bytes up to 100 MB and stops at the cap if an upstream length was understated (treat
truncated downloads as failed).

## Conversations, pagination, and SSE streams

### Conversation reads

- `GET /api/bots/:id/conversation` returns the full conversation without query params, or a window
  with `turns` / `start` / `before` (`before` + `start` returns `400`). See `ConversationPage` in
  `src/shared/api.ts` for `earlier`, `earlierFiles`, `before`, `version`, `draft`, `readPosition`,
  `confirmations`, and `retry`.
  `compactTools=1` asks for previews of settled tool calls: a call whose `arguments` or `result` is
  longer than 512 characters arrives cut to a preview with `compacted: true` (a JSON object result
  stays an object with its outcome and link fields, so folded receipts read the same). Handoff, T3
  Code thread, agent-exchange, and running calls always arrive whole. Without it, every call is whole.
  `toolCalls` also stays whole unless the read adds `livePreviews=1`. Web and iOS send both on
  every page read and notification prefetch.
- `GET /api/bots/:id/tool-calls/:callId` (`?messageId=MESSAGE_ID`, which names the message holding
  the call when a provider reuses call IDs) answers one saved call whole, redacted exactly as a
  conversation read would show it. A call the conversation does not hold answers `404`
  `tool_call_not_found`; an assistant the person cannot see answers `404` `assistant_not_found`.
  Clients read it the first time someone opens a previewed call and keep it for the session.
- `GET /api/bots/:id/files` (`?before=MESSAGE_ID`) lists messages with files before the window.
- `GET /api/bots/:id/read-position` and `PUT /api/bots/:id/read-position` read and save scroll
  state.

### Conversation SSE (`/api/bots/:id/events`)

Every SSE stream (`GET /api/bots/:id/events` and `GET /api/events`) emits `data: ping` after 25 s
of silence by default, or `event: ping` / `data: N` on open and after N s of silence with `?ping=N`
(whole seconds 10 to 60). Any event restarts the wait, so busy streams do not ping; treat every
line as liveness. Streams end on sign-out or visibility loss.

- Base stream: emits `data: change` (throttled to 1/s; urgent interactive writes such as
  approvals, confirmations, secure requests, and handoffs bypass the throttle). Refetch on open,
  reconnect, and `change`.
- `?inflight=1`: emits whole `event: inflight` (`{botId, message, activity, toolCalls}`) every
  250 ms (`LIVE_TICK_MS` in `src/server/conversation-routes.ts`), applying persisted-segment and
  private-agent redaction rules. Apply only while `activity.runId` matches the fetched active run.
- `?inflight=2`: sends the first `event: inflight` whole, then `event: inflight-delta`
  (`InflightDelta` in `src/shared/types.ts`, UTF-16 base lengths on the redacted text/reasoning)
  at 250 ms while the reply only grows. On length/`messageId` mismatch, discard, refetch, and
  reconnect.
- `?inflight=3` (used by web and iOS): sends `event: turn` (`TurnEvent` in `src/shared/types.ts`,
  including the running turn's saved `messages`, `after`, live `message`, `activity`, `toolCalls`,
  and structural `version`) plus `event: inflight-delta` every 50 ms (`TURN_TICK_MS`). The first
  nonblank reply text skips this wait even when reasoning is already queued. Server-side
  turn reads go immediately on landing and suppress redundant `data: change` notices for covered
  updates (`TURN_HOLD_MS` = 1500 ms fallback). Keep refetching on emitted `data: change` notices
  for approvals, requests, files, drafts, and read positions.
- `?livePreviews=1`: settled calls in `turn` messages and in every live event's `toolCalls` arrive
  as previews, as `compactTools=1` cuts them; read one whole with `tool-calls/:callId`, leaving out
  `messageId` for a call no saved message holds yet. Without it, a long turn's events grow with
  the square of its calls. Web and iOS send it.
- `?drafts=1`: emits `event: draft` with the caller's new draft revision number (never text) on
  committed draft edits or send clears.
- `?queue=1`: emits `event: queue` (`data: queue`) on committed `bot_queue` mutations.
- `?state=1`: when paired with `?inflight=1|2|3`, immediately emits the current active live
  turn/reply on connect so warm-resumed chats render without waiting for the next token.
- Backpressure on any `?inflight=` stream drops intermediate frames until the socket drains and
  then emits all accumulated state since the last delivered frame.

**Version ordering (`BOOT:EPOCH:GENERATION`):** Compare versions within the same `BOOT` by numeric
`EPOCH`, then `GENERATION` (`compareVersions` in `src/shared/inflight.ts`). A different `BOOT`
indicates a server restart and is incomparable: only the most recently requested conversation read
sets the view's `BOOT`. Hold a `turn` event from another `BOOT`, trigger one read (coalescing
concurrent asks), apply any matching `inflight-delta` to the held or placed turn, and place the
held turn only if the read matches its `BOOT` and is older; otherwise drop it. Within one `BOOT`,
overlay newer `turn` events on an older read, and drop turns whose `messages[0]` and `after` are
absent from held history (then refetch once).

### Bootstrap, roster, and household SSE (`/api/events`)

- `GET /api/bootstrap` and `GET /api/bots` accept `?roster=lean` for home-list fields only
  (`id`, `name`, `description`, `model`, `modelName`, `provider`, `harness`, `capabilities`,
  `shared`, `ownerId`, `avatar`, `voice`, `sessionId`, `activity`, `lastMessage`, `unread`). Fetch
  full writable configuration (`instructions`, `enabledTools`, `enabledSkills`,
  `enabledMcpServers`, `availableMcpServers`, `credential`) via `GET /api/bots/:id` before editing
  settings. When the runtime is unreachable, lean rows report `activity: "disconnected"`.
- `POST /api/connection/retry` invalidates the cached snapshot and reconnects/probes the runtime.
- `GET /api/events` (authenticated household SSE):
  - `event: roster` (`data: roster`): emitted at most 1/s only when the viewer's visible lean
    roster changes. Server shares one runtime snapshot across bootstraps for 1.5 s.
  - `event: groups` (`data: groups`): emitted once the viewer's visible group catalog is known on
    connect, and on subsequent changes (30 s poll while open, ~1 s after group/assistant writes).
  - `?group=ROOM_ID`: watches one visible group chat (~2 s poll, slowing to 30 s on errors) and
    emits `event: group` (`{"roomId","latestSeq"}`); fetch
    `GET /api/groups/:roomId/log?since=CURSOR&state=1`. Limits: 8 room streams per person, 24 rooms
    per household (`429` beyond limit); stream closes if the room gains another member's personal
    assistant.
  - `?state=1`: immediately emits `event: state` with `{"rosterDigest":"<16-hex-char SHA-256>"}`
    computed over the viewer's initial visible lean roster so clients can skip redundant refreshes.
  - Fallback polling: iOS polls bootstrap every 45 s; web polls every 5 min while the stream is
    live (45 s when down); keep a ~5 min group-catalog fallback and 30 s open-group fallback.

## Privacy, sharing, and routine-room guards

Personal assistants with a recorded `ownerId` are invisible to other members across all list and
read routes and return `404 assistant_not_found` on any direct route or `botId`/`profile` parameter
(mid-read visibility changes return `404` on the bot's own route or `503 assistants_changed`
elsewhere). Private agent exchanges inside shared transcripts are redacted.

- `POST /api/bots` records ownership before creating the assistant and returns `409` on duplicate
  ID or `502 created_incomplete` if post-create setup fails.
- `PATCH /api/bots/:id` making an assistant personal requires `"confirmPrivate": true` (else
  `409 private_confirmation_required`); concurrent visibility edits return `409 sharing_changed`.
  Sharing a main assistant or one with active check-ins/morning brief requires
  `"confirmMainCleared": true` (else `409 main_share_confirmation_required`).
- `DELETE /api/bots/:id` purges ownership, drafts, read positions, reply-card state, saved items,
  preference references, notifications, submissions, and trials so reused IDs start clean.
- Routine delivery guards (`POST /api/routines`, `PUT /api/routines/:id`,
  `PATCH /api/routines/:id/state`, `POST /api/routines/:id/run`, `DELETE /api/routines/:id`,
  `POST /api/bots`, `PATCH /api/bots/:id`): personal assistants accept only their owner as recipient
  and only rooms invisible to other members (`400 private_recipients`). Enabling, running, or
  changing sharing in a way that would expose a routine returns `409 routine_rooms` (or
  `409 routine_rooms_unknown` if rooms/routines cannot be read; `409 routine_ambiguous` when two
  visible assistants share a routine ID). Omit `roomIds` when absent from the read so hidden rooms
  are preserved.
- Routine scripts run on the server. Saving a routine that will run one, or turning it on with
  `PATCH /api/routines/:id/state`, needs a terminal administrator (`403 script_admin_required`) who
  confirmed within 2 h (`401 reauthentication_required`; confirm as for the
  [terminal](#system-terminal), then retry). Pausing, deleting, removing the script and a save
  that only turns it off stay open. An omitted `script` is unchanged; `null` removes it. Reads add
  `scriptOwner`, a sentence to show beside the script.

## Direct routes

`GET /api/native/routes` returns `{ "routes": DirectRoute[] }` (`lan` before `tailnet`, IPv4
literal `https://ADDRESS:PORT`, base64url SHA-256 DER `certificateSha256`; treat `404` as empty
and skip malformed entries). Primary origin stays canonical for Keychain, caches, links, and
sign-in.

- On a direct route IP, pin strictly to `certificateSha256` (self-signed, no hostname) and abort
  any other certificate. Learn pins only over the primary origin or an already-pinned route.
- Direct listeners serve only bearer-authenticated `/api/` routes (no cookies, no `Origin`, no
  WebSockets; under `/api/auth/` only `POST /api/auth/native/renew` and `POST /api/auth/logout`).
  Everything else returns `403 direct_route_refused`.
- Probe each route with `GET /api/native/routes` (3 s timeout) on foreground, network change, and
  every 2 minutes. On network error, bench that route for 1 minute and fall back to the primary
  origin only when the request could not have reached the server (pre-connect, TLS failure, or
  `GET`); never auto-replay timed-out writes.

## Submissions, retries, form IDs, steering, and progress lines

- `POST /api/bots/:id/messages` and `POST /api/bots/:id/steer` (`MessageRequest` ->
  `SubmissionReceipt` in `src/shared/api.ts`) admit once per `requestId`. Reusing a `requestId`
  with identical content returns the recorded receipt; different text, files, or sender returns
  `409 submission_conflict`. Ordinary messages use random UUID v4 (UUID v8 is reserved for retries
  and rejected with `400` on ordinary sends).
- `GET /api/submissions/:id` returns the receipt (visible to the sender, or any viewer of the
  assistant for a retry claim).
- **One retry per failed turn:** `POST /api/bots/:id/messages` with `retryOf` (user message ID in
  current conversation; forbidden on `/steer` or with `draftBaseRevision`) claims that failed turn
  `(botId, retryOf, activity.runId)` using its deterministic UUID v8 `requestId`. Anyone viewing
  the assistant gets the same claim (`ConversationPage.retry` while `activity.state === "failed"`).
  For `uncertain` receipts, poll `GET /api/submissions/:id` (0, 2, 4, 8, 16 s, then every 30 s)
  and retry only with `reviewedUncertain: true` when `idempotency` is supported.
- **Deterministic IDs (`src/shared/retry-id.ts`, test vectors in `tests/retry-id.test.ts`):**
  - Retry UUID v8: SHA-256 of NUL-joined `wildbots-retry`, `botId`, `retryOf`, and `runId` (empty
    if none), first 16 bytes with version 8 (`byte6 & 0x0f | 0x80`) and RFC 9562 variant
    (`byte8 & 0x3f | 0x80`).
  - Form UUID v4: SHA-256 of NUL-joined `wildbots-form`, private `formKey` (from
    `GET /api/bootstrap`; never log or share), `botId`, `messageId`, `cardId`, and decimal attempt
    index (`0`, advancing only after `rejected`), first 16 bytes with version 4
    (`byte6 & 0x0f | 0x40`) and RFC 9562 variant.
- **Clarify questions:** `POST /api/bots/:id/requests/:approvalId` accepts
  `{ answers, answerFormat?: "json" }`. With `answerFormat: "json"`, multi-select answers must be
  non-empty JSON string arrays (`400` otherwise). `recommended` names the single ` (Recommended)`
  option index (pre-select for single-choice only).
- **Steering and admission `turn`:** `SubmissionReceipt.steered` / `Message.steered` mark messages
  injected into a running turn. `turn` is `started`, `queued`, `joined`, `none` (nothing admitted;
  restore draft and show `message`), or `unknown`. Compare `Conversation.version` against
  `receipt.admittedVersion` via `compareVersions` to avoid mistaking a prior settled turn for the
  new one.
- **Progress lines:** `Message` rows with `interim: true` and synthetic `-progress-` IDs represent
  short pre-tool status lines (`POST /api/saved` rejects them with `400`). See
  [Progress lines](HouseholdExperience.md#progress-lines).

## Harnesses, message queues, and drafts

- `GET /api/bootstrap` returns available `harnesses` (`HarnessOption[]`); each `Bot` carries its
  `harness` and any per-bot `capabilities` overrides. Send `harness` on `PATCH /api/bots/:id` only
  when changing it (switching harnesses starts a fresh session). `harnesses` and the runtime status
  are the last known answers, so no read waits on a CLI version check after the first ever start;
  stale ones are asked again behind the reply. `POST /api/connection/retry` waits for new answers.
- **Queue (`queueManagement` capability):** `GET /api/bots/:id/queue`,
  `PATCH /api/bots/:id/queue/:itemId`, `POST /api/bots/:id/queue/:itemId/reorder`,
  `POST /api/bots/:id/queue/:itemId/send-now`, and `DELETE /api/bots/:id/queue/:itemId`. Mutations
  return the updated queue (or `409` if already claimed). `send-now` also sends at once when the
  assistant is idle. An item private to another member carries `restricted: true`, and changing it
  answers `409 queue_item_private`. Steering another member's private reply answers
  `409 turn_private`. The queue carries `paused` (`failures` after two failed replies in a row,
  `interrupted` after a cut-off reply) while its next message waits for a person. Watch live updates via `?queue=1` on
  `/api/bots/:id/events`: while that stream is live, web and iOS read the queue on each notice, on
  connect and every 2 min; the 3 s poll runs only while it is down.
- **Drafts (`SavedDraft` in `src/shared/types.ts`):** `GET /api/bots/:id/draft` and
  `PUT /api/bots/:id/draft` (`{ text, attachments, baseRevision? }`). Stale `baseRevision` returns
  `409 draft_conflict` with the current `draft`; identical content is idempotent. Sending with
  `draftBaseRevision` clears the server draft (advancing `revision` with `reason: "sent"` and
  updating `sentRevision`) unless another device saved a newer edit or the receipt returned
  `turn: "none"`. Client merge invariants are shared by `src/app/draft-merge.ts` and `Draft.merge`
  in `ios/AgentInterface/DraftAndSubmissionModels.swift`. Divergent edits pause sends and saves
  until resolved. Flush on hide/switch, retry with 1–30 s backoff, and listen to `?drafts=1`
  with 30 s fallback.
- **Search** matches word stems and accents, and returns messages holding every word first, then
  ones holding some, newest first among equals. Very common words list only their newest 1,000
  matches. Pass `nextCursor` as `cursor` with the same filters.
  `routinesUnavailable` indicates partial results. History pages contain up to 100 messages.
- **Today** returns up to 50 unreviewed email and event cards in `readyDrafts`. A revised
  email can include its `previous` draft. Send `{ botId, messageId, cardId }` to
  `PUT /api/today/reviewed` for an idempotent, account-specific receipt. The source must
  still be visible. No external action or read marker changes.
  The first 50 open tasks appear in `tasks`. The visible totals in `taskCounts` include
  `open`, `completed`, `due`, and `decisions`. A due task counts toward `due` only in the
  summary. Pass `nextTaskOffset` to `GET /api/tasks?status=open&offset=…` to continue.
  Subsequent pages return up to 100 tasks and an optional `nextOffset`.
- **Tasks** accept `followUpAt` with a UTC offset or Z and return UTC timestamps. Omit the
  field on PATCH to keep it, or send null to clear it. Due tasks sort ahead of other open tasks.
  Tasks require `revision` on PATCH and as a query parameter on DELETE. Refresh on
  `409 task_conflict`. Send `retryDelivery: true`, `reopen: true` or `resume: true` alone
  with the revision. Both reopen and resume require a completed task. Only resume queues
  a new assignment with its current notes.
- **Routine previews** accept an optional IANA `timezone`. A manual run can return `skipped` with
  a reason in `message` and optional `nextRunAt`.

## Active API route index

All routes below require authentication and follow the exact request/response schemas in
`src/shared/api.ts` (and fixtures in `ios/AgentInterfaceTests/Contract/*.json`).

| Area                | Routes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Notes                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Today & discovery   | `GET /api/today` (`?since`, `?pending=1`), `PUT /api/today/seen`, `PUT /api/today/reviewed`, `GET /api/search` (`?q`, `?botId`), `GET /api/bots/:botId/history/:sessionId`, `GET` / `POST /api/saved`, `DELETE /api/saved/:id`, `GET /api/automations`, `PUT /api/usage/background-limit`, `GET /api/usage/accounts` (`?refresh=1`)                                                                                                                                                                                                                                                                                                                                                               | `GET /api/today` omits `generatedAt` from ETag (304 on unchanged recap); `?pending=1` returns slow bots (>2 s) as `pending: true`. `GET /api/usage/accounts` caches 60 s (15 s on error/refresh), then answers from the last good read, kept across restarts and over a failed read, with `refreshing: true` while a background read replaces it (`?refresh=1` blocks). |
| Models & inference  | `GET /api/models`, `GET` / `PATCH /api/bots/:id/inference`, `GET` / `PUT /api/bots/:id/skills`, `PUT /api/bots/:id/avatar`, `POST /api/bots/:id/uploads`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | `InferenceSettings` returns `reasoning`, `speed` (`normal` / `fast` active native tiers; `auto` / `ultrafast` legacy persisted values), and `options?: InferenceOptions` (`src/shared/types.ts`).                                                                                                                                                                       |
| Provider accounts   | `GET` / `POST /api/provider-accounts`, `PATCH` / `DELETE /api/provider-accounts/:id`, `POST /api/provider-accounts/:id/check`, `POST /api/provider-accounts/:id/sign-in`, `POST /api/provider-accounts/:id/sign-out`, `POST /api/provider-accounts/providers/:harness/update`, `GET` / `DELETE /api/provider-accounts/flows/:flowId`                                                                                                                                                                                                                                                                                                                                                              | Manages provider credentials, login flows, and CLI updates (`?refresh=1` on `GET /api/provider-accounts` refreshes status and clears the model cache).                                                                                                                                                                                                                  |
| Memory & learning   | `GET /api/bots/:id/memory`, `PUT` / `PATCH` / `DELETE /api/bots/:id/memory/:target`, `GET /api/bots/:id/learning`, `GET /api/bots/:id/learning/revisions`, `PUT /api/bots/:id/learning/settings`, `POST /api/bots/:id/learning/proposals/:revisionId/approve`, `POST /api/bots/:id/learning/proposals/:revisionId/reject`, `POST /api/bots/:id/learning/revisions/:revisionId/undo`                                                                                                                                                                                                                                                                                                               | Memory docs use SHA-256 optimistic `revision` guards (`409` on conflict) and report `refresh.state` as `"pending"` or `"next_turn"` (edits take effect at the assistant's next turn boundary).                                                                                                                                                                          |
| Voice & Live Talk   | `POST /api/bots/:id/voice/transcribe`, `POST /api/bots/:id/voice/speak`, `GET /api/voice/audio/:audioId`, `PUT /api/bots/:id/voice`, `POST /api/bots/:id/talk/session`, `POST /api/bots/:id/talk/ask`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | See [Live Talk protocol](#live-talk-protocol) below. Transcription accepts multipart `audio` up to 8 MiB; read-aloud caps at 12,000 chars.                                                                                                                                                                                                                              |
| Reply cards         | `GET` / `PUT /api/bots/:id/messages/:messageId/cards/:cardId/state`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Per-account checklist/itinerary state.                                                                                                                                                                                                                                                                                                                                  |
| Routines            | `GET` / `POST /api/routines`, `PUT` / `DELETE /api/routines/:id`, `PATCH /api/routines/:id/state`, `POST /api/routines/:id/stop`, `GET /api/routines/templates`, `POST /api/routines/preview`, `POST /api/routines/:id/run`, `GET /api/routines/:id/runs/:requestId`, `GET /api/bots/:botId/routine-runs`, `GET /api/bots/:botId/routines/:routineId/results`, `GET /api/bots/:botId/routines/:routineId/results/:resultId`                                                                                                                                                                                                                                                                       | Persist `requestId` before `POST /api/routines/:id/run`; recheck with `GET /api/routines/:id/runs/:requestId` without auto-replaying.                                                                                                                                                                                                                                   |
| Group chats         | `GET` / `POST /api/groups`, `GET` / `PATCH` / `DELETE /api/groups/:roomId`, `GET /api/groups/:roomId/log` (`?since`, `?state=1`), `POST /api/groups/:roomId/messages`, `POST /api/groups/:roomId/stop`, `POST /api/groups/:roomId/context`                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Routine posts arrive as `message.user` with `actor.id` starting with `cron:` / `cron-notice:`. Purpose max 500 chars, notes max 4,096 UTF-8 bytes.                                                                                                                                                                                                                      |
| Tasks & channels    | `GET` / `POST /api/tasks`, `PATCH` / `DELETE /api/tasks/:id`, `GET /api/confirmations`, `POST /api/bots/:id/confirmations/:confirmationId`, `GET /api/deliverables`, `GET` / `POST /api/channels`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Tracked SQLite tasks (`working`, `needs_input`, `ready_for_review`, `done`), external action confirmations, generated deliverables, and main-assistant topic channels.                                                                                                                                                                                                  |
| Vault & integration | `GET /api/bots/:id/vault`, `POST /api/bots/:id/vault/logins`, `PATCH` / `DELETE /api/bots/:id/vault/logins/:itemId`, `POST /api/bots/:id/vault/secrets`, `DELETE /api/bots/:id/vault/secrets/:name`, `POST /api/bots/:id/secure-requests/:requestId`, `GET /api/integrations`, `POST /api/integrations/:id/check`, `POST /api/integrations/:id/connect`, `POST /api/integrations/:id/disconnect`, `POST /api/integrations/mcp`, `GET` / `DELETE /api/integrations/flows/:flowId`, `POST /api/integrations/flows/:flowId/callback`, `GET /api/google`, `PUT` / `DELETE /api/google/client`, `POST /api/google/:service/connect`, `POST /api/google/:service/disconnect`, `POST /api/google/finish` | See [Passwords and logins](PasswordsAndLogins.md) and [Integrations](Integrations.md).                                                                                                                                                                                                                                                                                  |

### Live Talk protocol

`PUT /api/bots/:id/voice` selects any OpenAI or xAI Grok voice from `src/shared/voice.ts` (default
`marin` for OpenAI, `eve` for Grok). `POST /api/bots/:id/talk/session` (no body, requires
`liveVoice`, `Cache-Control: no-store`, rate-limited to 1/5 s and 20/hour per person, `429` beyond)
mints a short-lived realtime secret:

- **OpenAI Realtime:** Returns `{ clientSecret, expiresAt, model, voice }`. Web negotiates WebRTC
  against `https://api.openai.com`; iOS connects over
  `wss://api.openai.com/v1/realtime?model=<model>` with `Authorization: Bearer <clientSecret>`.
  The server preconfigures the session; clients send 24 kHz mono PCM, tool-loop events, and
  `conversation.item.truncate` on barge-in.
- **xAI Grok Voice:** Returns `{ clientSecret, expiresAt, model, voice, provider: "xai", wsUrl,
  sessionUpdate, sessionUpdateJson }` where `wsUrl` is
  `wss://api.x.ai/v1/realtime?model=<model>`. Both web and iOS connect over WebSocket with the
  short-lived secret, immediately send the server-supplied `sessionUpdate` / `sessionUpdateJson`
  payload, and stream 24 kHz mono PCM.

`POST /api/bots/:id/talk/ask` (`{ requestId, request, heard? }`) admits the spoken request as an
ordinary message and long-polls up to 20 s, returning `state` (`done`, `working`, `needsApproval`,
`needsAnswer`, `interrupted`, `refused`), optional `text`, and `progress: { ids, text }` for
unheard progress lines (`heard` max 500 IDs / 512 chars each; repeat the same `requestId` while
non-terminal).

## Preferences, chat style, and main assistant

`PATCH /api/preferences` selects merge-patch vs whole-object semantics strictly from `Content-Type`
(`src/shared/types.ts`, `src/app/preference-queue.ts`):

| `Content-Type`                 | Kind                        | Omitted fields                                                                                                                                                                                                         |
| ------------------------------ | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `application/merge-patch+json` | JSON Merge Patch (RFC 7396) | Keep saved values. List fields replace whole; `notifications` merges key by key; `null` clears `ClearablePreference` fields or quiet hours; `mainBotId`, `checkIns`, `morningBrief`, and `modelFavorites` are ignored. |
| `application/json`             | Whole object                | Cleared, except `modelFavorites`, `startPage`, `chatStyle`, `ownBubble`, `notifications`, `hiddenRoutineRuns`, and `mainSuggestionDismissed` (kept). `mainBotId`, `checkIns`, and `morningBrief` are always ignored.   |

Client queue invariants: send only changed fields as `application/merge-patch+json` (encoding
cleared optionals as explicit JSON `null`), send patches sequentially as tapped without recomputing,
drop failed patches from the local overlay while continuing queued ones, ignore bootstrap reads
that overlapped an in-flight save, and discard queued/in-flight state on account switch or sign-out.

- `PUT /api/preferences/models`: saves `{ modelFavorites }`.
- `chatStyle` (`"bubbles"` default or `"classic"`) and `ownBubble` (`"tint"` default or `"solid"`):
  solid-fill 4.5:1 OKLCH contrast derivation is shared by `src/app/bot-tint.ts`, `SolidBubble.fill`
  on iOS, and `ios/AgentInterfaceTests/Vectors/solid-bubble.json`.
- `PUT /api/preferences/main`: `{ "botId": "ID" | null }` (explicit `null` clears; changing or
  clearing turns off check-ins and morning brief). Refusals: `404 assistant_not_found`,
  `409 main_not_personal`, `409 main_routine_delivery` (when any routine posts outside its own
  chat).
- `PUT /api/preferences/check-ins`: `{ "enabled", "everyHours": 1–4, "timezone" }`. Refusals:
  `400 check_in_hours`, `409 main_required`.
- `PUT /api/preferences/morning-brief`: `{ "enabled", "timeOfDay": "HH:MM", "timezone" }`.
  Refusals: `400 morning_brief_time`, `409 main_required`.
- Both accept an optional `allowUnattendedActions`, and both preference objects report it. Leaving
  it out keeps the saved value.
- Managed main-assistant routines carry `managed: "check-in"` or `"morning-brief"` (routine
  edit/pause/delete return `409 check_in_managed` or `409 morning_brief_managed`; non-own-chat
  delivery returns `409 routine_chats`).
- Transcript `message_bot` handoffs and incoming agent envelopes link to another assistant's chat
  when their target/sender matches a visible assistant in bootstrap `bots` (fan-outs link none).

## Google connections

`GET /api/google` returns `GoogleStatus` ([google.ts](../src/shared/google.ts)); `setup` is present
only for a household administrator, who alone may `PUT` or `DELETE /api/google/client`. The secret
is never returned.

`POST /api/google/:service/connect` returns the Google sign-in `url`. A native client opens it in
the system browser with the `agentinterface` callback scheme, which returns
`agentinterface://google/callback?flow=…&key=…` or `?error=access_denied`. It then finishes with
`POST /api/google/finish` `{ "flowId", "key" }` under its own session.
[Integrations](Integrations.md#google-calendar-and-gmail) describes what a connection allows.

## Native notifications

| Method and route                 | Body or response                                                                              |
| -------------------------------- | --------------------------------------------------------------------------------------------- |
| `GET /api/native/push/config`    | `{ "available": true, "environment": "sandbox" \| "production" }` or `{ "available": false }` |
| `PUT /api/native/push/device`    | `{ "deviceId": "UUID", "token": "HEX_16_TO_256_BYTES" }`                                      |
| `DELETE /api/native/push/device` | `{ "deviceId": "UUID" }`                                                                      |
| `POST /api/native/push/test`     | `{ "botId": "ID" }`; queues a test notification for the signed-in user                        |

APNs tokens are bound to user, installation UUID, and native session; the server chooses
`APNS_ENVIRONMENT` (`sandbox` for Debug, `production` for TestFlight/App Store; unknown fields are
rejected). Cross-account device collisions return `409` until the former session ends (iOS retries
after 65 s). Unconfigured hosts return `409` on register/test while keeping `DELETE` available.

APNs and Web Push share the durable outbox, privacy checks (evaluated at event time), and relative
deep-link `url` (`/?bot=ID`, optional `&routine=ID`, or `/?view=today`; reject external URLs).

- **Payload and actions:** `aps.thread-id` = `botId`; `apns-collapse-id` = `tag` (or base64url
  SHA-256 if >64 chars/non-ASCII); `aps.filter-criteria` = `botId` or `"household"`; assistant
  alerts carry `account` (first 16 hex chars of SHA-256 of `wildbots-account:<userId>`), `botId`,
  and `aps.mutable-content: 1` for the Notification Service Extension (reads App Group avatars only,
  never tokens); finished 1:1 replies set `aps.category: "REPLY"` (draft-only reply action). Drop
  order above 4,000 bytes: actions, then grouping/filter/mutable fields (omitted for IDs >200
  bytes).
- **Badge and Web Push:** `aps.badge` counts visible unread chats plus chats with pending decisions
  (`src/shared/unread.ts`, mirrored by iOS `UnreadChats`). Read-elsewhere clears send a background
  push (`clear.tags` + `badge`) followed by a silent `{ "aps": { "badge": N } }` alert at priority 5. Web Push uses `POST /api/push/subscriptions`, `POST /api/push/subscriptions/status`,
  `DELETE /api/push/subscriptions`, `POST /api/push/test`, and `scripts/service-worker.js`
  (`OPEN_CHAT` window focus).
- **Chat presence:** `PUT /api/bots/:id/presence` (`{ "client", "state": "active" | "left" | "idle" }`)
  every 15 s while a chat is visible and active (`idle` after 5 min inactive without marking read;
  server expires presence after 45 s). Open or already-read chats silence notifications everywhere
  (except routine results and security alerts) and trigger iOS background `clear.tags` pushes.

### Reminders

One alert at an exact time, sent through this outbox without running an assistant.
`GET /api/reminders` returns `{ you, members, reminders }`: everything open and addressed to you,
plus what you set for others that has not alerted. `POST /api/reminders` takes
`{ text, at, recipientId? }` (`at` needs `Z` or an offset). `POST /api/reminders/:id/snooze`
(`{ at }`) and `/done` are the recipient's; `/cancel` is the recipient's or creator's; `/restore`
undoes done or cancel. Anyone else gets `404`. The notification opens
`/?view=today&reminder=ID`, is Time Sensitive on iOS, is never batched, and waits out quiet hours
only when someone else set it. One that came due during downtime says it is late.

### Household lists

Every member sees the same lists. `GET /api/lists` returns `{ lists: [{ id, name, items }] }`;
items carry `addedBy` (`{ person?, assistant? }`), `addedAt` and, once checked,
`checked: { by, at }`. Changes name one item, so concurrent edits both land, and answer
`{ list }`. `POST /api/lists` takes `{ name }` and returns the existing list of that name.
`POST /api/lists/:id/items` takes `{ items: [{ id?, text }] }` (max 60) and also returns `added`,
a count; send a UUID `id` per item so a retry adds nothing. `PATCH` on
`/api/lists/:id/items/:itemId` takes `{ checked }`, `DELETE` removes it, `/clear` removes checked
ones and returns `cleared` IDs, `/items/restore` takes `{ ids }`. `DELETE /api/lists/:id` and
`/restore` delete and undo. Clients poll every 5 seconds.

### Device activity

Notifications route only to the signed-in person's active devices. Each installation generates a
persistent lowercase UUID **device ID** (iOS uses its push `deviceId`; web stores one per browser
profile and attaches it via `POST /api/push/subscriptions` or `/api/push/subscriptions/status`).
Signing into a browser profile whose Web Push endpoint and matching `keys` belonged to a prior
member takes over that subscription (`409` if `keys` differ).

| Route                       | Body                                                                                                              |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `PUT /api/devices/activity` | `{ "deviceId": "UUID", "state": "active", "idleMs": 0..299999 }` or `{ "deviceId": "UUID", "state": "inactive" }` |

Either body may add `timezone` (IANA name), used to show this member reminder times.

Send `active` every 15 s while foreground/focused and touched within 5 minutes, computing `idleMs`
at send time (at most one request in flight plus one queued latest); send `inactive` on hide, blur,
5-minute idle, sign-out, or account switch. A device is active while its heartbeat is <45 s old,
input <5 min old, and session signed in. Another account's `active` report for the same `deviceId`
returns `409` until the prior session signs out or expires.

When any active device can receive notifications, only active devices get alerts (other iOS devices
get a priority-5 badge-only push; other browsers wait until next open). When no active device can
receive, every device gets the alert; security alerts and reminders always go to every device. Configure
`APNS_TEAM_ID`, `APNS_KEY_ID`, `APNS_TOPIC`, `APNS_PRIVATE_KEY_FILE`, and `APNS_ENVIRONMENT`
together (ES256 cached tokens, HTTP/2 over TLS, 4 KB max payload, 15 s timeout).

## Shared computer

Native desktop streaming uses a nonpersistent `WKWebView` without a web session (see
[Shared computer](SharedComputer.md)):

1. `POST /api/computer/desktop` (`{ viewerId? }`) returns a single-use 30 s ticket
   `{ path: "/api/computer/desktop/ws?ticket=...", expiresAt, viewerId }`.
2. Load `ORIGIN/native/computer#path=ENCODED_PATH&control=0`. The socket requires no bearer token
   or cookie and closes when the issuing native session ends.
3. `POST /api/computer/control` (`{ action: "take" | "release", viewerId, override? }`) toggles
   control; update `control=1` or `0` in the fragment without reconnecting, or supply a new `path`
   to reconnect. While another member holds control, `take` returns `409 computer_control_held`
   unless `override` is `true`; send it only after the person confirms. The socket drops keyboard,
   pointer and clipboard input from any viewer but the holder's. `GET /api/computer` includes
   `control.viewerId` for the holder only.
4. The `computer` script message handler receives `{ type: "connected" }`,
   `{ type: "disconnected", reason: "closed" | "lost" }`, or
   `{ type: "failed", reason: "invalid_ticket" | "viewer_unavailable" | "rejected" }`.

### Confirming it's you

Opening the system terminal requires confirmation within the last 2 hours. Re-run the sign-in flow
with `purpose=confirm` (`/native/sign-in?...&purpose=confirm`; any other `purpose` returns `400`)
and exchange the callback via `POST /api/auth/native/confirm` (bearer token, no `Origin`,
`{ code, state, codeVerifier }`) -> `{ confirmedAt }`. Failures leave the session signed in:
`401 confirmation_expired` (invalid/used/expired code or Google credential >10 min old / missing
`iat`) or `403` (different household member or browser session).

### System terminal

`GET /api/computer` reports `terminal: { available, target, reason?, confirmationRequired? }`.

1. `POST /api/computer/terminal` (`{}`) returns a single-use 30 s ticket
   `{ path: "/api/computer/terminal/ws?ticket=...", expiresAt, sessionId, target }` (or
   `401 reauthentication_required` if confirmation >2 h old, `403` for non-admin, `409` if
   unavailable/maintenance).
2. Load `ORIGIN/native/terminal#path=ENCODED_PATH` (socket closes when the native session ends).
   The page adds `&stream=new`, or `&stream=ID&offset=N` after a drop: the server keeps a dropped
   attachment 30 s with its last 256K chars of output and sends only what the page missed
   (`{type:"attached", stream, offset, resumed}` first; `resumed: false` means a fresh redraw).
3. `POST /api/computer/terminal/end` (`{ sessionId }`) ends the caller's shell.

The `terminal` script message handler receives `connected`, `disconnected` (`closed` | `lost`),
`failed` (`invalid_ticket` | `viewer_unavailable`), `ended`, `error` (`message`), and `focus`.
The page never raises the web keyboard; iOS drives input via `terminalInput({ text, control? })` /
`terminalInput({ key })` (`enter`, `tab`, `backspace`, `escape`, `delete`, `left`, `up`, `right`,
`down`, `home`, `end`, `pageUp`, `pageDown`) and `terminalPaste(text)` (up to 8,192 chars,
bracketed when requested).

### Handoff requests

Computer handoff cards arrive in `attention` (`kind: "computer"`, `{ epoch, sessionId, reason,
whatToDo }`). Taking over and handing back resolves the request automatically; declining calls
`POST /api/bots/:id/computer-handoffs/:requestId` with `{ decision: "decline", epoch, sessionId }`
(`{ status: "ok" | "expired" }`, or `409` on binding mismatch). Sending a chat message via
`POST /api/bots/:id/messages` closes open questions, secure requests (when sent by the requesting
member), and handoffs after admission.

## Crash reports, Linked Macs, Live Activity, Widgets, and Updates

- **Crash reports:** `POST /api/client-errors` accepts web and iOS MetricKit diagnostics (`kind`:
  `render` | `error` | `rejection` | `crash` | `hang`, `platform`, `message`, `stack`, `route`,
  `release`; bounds in `CLIENT_ERROR_LIMITS` in `src/shared/api.ts`). Logged as warnings, not
  stored; 20 reports per person per 10 minutes (`429` -> drop, do not retry). Never send tokens or
  URL queries (`withoutUrlQueries`).
- **Linked Macs:** `GET /api/mac/devices` and `DELETE /api/mac/devices/:id` manage linked Macs
  (show "Update available" when a device has the optional `availableVersion`);
  see [WildBots for Mac](MacLink.md#protocol-version-1) for enrollment and WebSocket protocol v1.
- **Live Activity (`src/shared/live-activity.ts`):**
  - `GET /api/native/live-activity` (`?deviceId=UUID&local=1`), `PUT /api/native/live-activity`
    (`{ deviceId, token, botIds?, scope? }`), `DELETE /api/native/live-activity`
    (`{ deviceId, token }`), `PUT /api/native/live-activity/start` (`{ deviceId, token, scope }`),
    `DELETE /api/native/live-activity/start` (`{ deviceId }`).
  - `LiveState` (`title`, `activeCount`, `attentionCount`, `updatedAt`, up to 4 `rows` ordered
    attention -> failed/interrupted -> active -> done, Unix epoch seconds for `updatedAt`/`since`,
    kept <3,500 JSON bytes) is both the GET response `state` and APNs `content-state`
    (`apns-push-type: liveactivity`, topic `<APNS_TOPIC>.push-type.liveactivity`).
  - `scope` is `base64url("<serverOrigin>|<userId>")` (`400` if mismatched). Push updates throttle
    to 15 s (immediate on attention rise, completion, or active-count change), refresh every 5 min
    for the 15-min `stale-date`, and `end` after grace (8-hour max disconnect hold). Dismissed
    runs are suppressed from push-to-start until a new run begins.
  - Stopping work: `POST /api/bots/:id/stop` accepts `{ account }` (iOS Live Activity; `409` on
    account mismatch) or `{ runId }` (web; `409 run_changed`), or `{}` (`409 nothing_to_stop`).
- **Widgets:** App writes a token-free App Group snapshot on refresh (stale after 30 min) and
  clears it on sign-out/account switch. Worker checks visible rosters every 30 s and sends
  background push `{ "aps": { "content-available": 1 }, "refresh": ["widgets"] }` at most every
  15 min per device; iOS also schedules `dev.agentinterface.ios.widgets`. Taps open
  `agentinterface://open?bot=ID`.
- **Universal links and Handoff:** `GET /.well-known/apple-app-site-association` (served when APNs
  is configured, else `404`) advertises `APNS_TEAM_ID.APNS_TOPIC` for `/?bot=ID` and
  `/?view=today` (`applinks` and `activitycontinuation`, matching `LINK_DOMAIN` in
  `ios/tools/generate-project.mjs`).
- **App updates:** When both `IOS_APP_LATEST_BUILD` and `IOS_APP_UPDATE_URL` (HTTPS) are set,
  bootstrap includes `nativeApp: { latestBuild, updateUrl }` compared against `CFBundleVersion`.

Protocol references:
[Apple APNs requests](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns),
[Apple APNs connections](https://developer.apple.com/documentation/usernotifications/establishing-a-connection-to-apns),
and [Google ID token verification](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token).
